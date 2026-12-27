import fs   from "fs";
import path from "path";
import mongoose from "mongoose";
import cloudinary   from "../config/cloudinary.js";
import Document     from "../models/Document.js";
import DocumentChapter from "../models/DocumentChapter.js";
import FlashCard    from "../models/FlashCard.js";
import Quiz         from "../models/Quiz.js";
import ChatHistory  from "../models/ChatHistory.js";
import { extractTextFromFile } from "../utils/fileParser.js";
import { splitTextIntoChunks } from "../utils/chunker.js";
import { buildChapters } from "../utils/chapters.js";
import { isAdmin as userIsAdmin, canOpenDocument, notApprovedMessage } from "../utils/docAccess.js";
import { deleteBank } from "../utils/questionBank.js";

// ── Upload to Cloudinary then clean up temp file ─────────────────────────────
const cloudinaryReady = () =>
  !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);

async function uploadToCloudinary(localPath, originalName) {
  const ext          = path.extname(originalName).toLowerCase().replace(".", "");
  const resourceType = ext === "pdf" ? "image" : "raw";
  const opts = {
    folder:        "lms-documents",
    resource_type: resourceType,
    use_filename:  false,
    tags:          ["lms", ext],
  };
  // "raw" files (ppt/pptx/doc/docx) need the extension in the public_id,
  // otherwise the URL has no extension and previews/downloads break.
  if (resourceType === "raw") opts.public_id = `lms-${Date.now()}-${Math.round(Math.random() * 1e9)}.${ext}`;

  const result = await cloudinary.uploader.upload(localPath, opts);
  fs.unlink(localPath, () => {});
  return {
    url:          result.secure_url,
    publicId:     result.public_id,
    resourceType,
    bytes:        result.bytes,
  };
}

async function deleteFromCloudinary(publicId, resourceType = "image") {
  if (!publicId) return;
  await cloudinary.uploader
    .destroy(publicId, { resource_type: resourceType })
    .catch(e => console.warn("Cloudinary delete failed:", e.message));
}

// ── POST /api/documents/upload ────────────────────────────────────────────────
export const uploadDocument = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: "No file received." });
  }
  const localPath = req.file.path;

  try {
    const {
      title, description,
      className = "", term = "", subject = "",
    } = req.body;

    const uploaderRole = req.user.role ?? "student";
    const isTeacherOrAdmin = uploaderRole === "teacher" || uploaderRole === "admin";

    // 1. Extract text from temp file
    let extracted;
    try {
      extracted = await extractTextFromFile(localPath);
    } catch (err) {
      fs.unlink(localPath, () => {});
      return res.status(422).json({ success: false, message: err.message });
    }

    // 2. Upload to Cloudinary (if not configured, keep the extracted text so notes/AI still work)
    let cloud;
    if (!cloudinaryReady()) {
      console.warn("⚠️  Cloudinary env vars missing — storing extracted text only (no file preview).");
      fs.unlink(localPath, () => {});
      cloud = { url: "", publicId: `local-${Date.now()}`, resourceType: "raw", bytes: req.file.size };
    } else {
      try {
        cloud = await uploadToCloudinary(localPath, req.file.originalname);
      } catch (err) {
        fs.unlink(localPath, () => {});
        const detail = err?.message || err?.error?.message || "unknown error";
        console.error("Cloudinary upload failed:", err);
        return res.status(500).json({ success: false, message: "File storage failed: " + detail });
      }
    }

    // 3. Chunk text for RAG
    const chunks = splitTextIntoChunks(extracted.text, 1200, 100);

    // 3b. Detect chapters (PDF bookmarks → "Chapter N" headings → page blocks)
    let built = { source: "none", chapters: [] };
    try {
      built = buildChapters(extracted);
    } catch (e) {
      console.warn("Chapter detection failed (non-fatal):", e.message);
    }

    // Only admin uploads are auto-approved and published immediately.
    // Teachers must have their materials approved by admin before they go live.
    const isAdmin = uploaderRole === "admin";

    const approvalStatus = isAdmin ? "approved" : "pending";
    const isPublic       = isAdmin;

    const doc = await Document.create({
      userId:       req.user._id,
      uploaderRole,
      uploaderName: req.user.name ?? "",
      title:        (title || req.file.originalname).trim(),
      description:  (description || "").trim(),
      fileName:     req.file.originalname,
      filePath:     cloud.publicId,
      cloudPublicId: cloud.publicId,
      cloudResourceType: cloud.resourceType,
      fileUrl:      cloud.url,
      fileSize:     cloud.bytes,
      fileType:     extracted.fileType,
      pages:        extracted.numPages,
      extractedText: extracted.text.slice(0, 100_000),
      chunks,
      chapterSource: built.source,
      chapters: built.chapters.map(({ text, ...meta }) => ({ ...meta, chars: text.length })),
      status:       "ready",
      className:    className || "",
      term:         term || "",
      subject:      subject || "",
      approvalStatus,
      isPublic,
      approvedBy:   isAdmin ? req.user._id : null,
      approvedAt:   isAdmin ? new Date() : null,
    });

    // Save each chapter's text. If this fails the upload still works — chapter quizzes just stay off.
    if (built.chapters.length) {
      try {
        await DocumentChapter.insertMany(
          built.chapters.map((c) => ({ documentId: doc._id, ...c }))
        );
      } catch (e) {
        console.error("Saving chapters failed (non-fatal):", e.message);
        doc.chapters = [];
        doc.chapterSource = "none";
        await doc.save().catch(() => {});
      }
    }

    return res.status(201).json({
      success: true,
      message: isAdmin
        ? "Material uploaded and published successfully."
        : "Uploaded. It will be available once an admin approves it.",
      document: {
        _id:            doc._id,
        title:          doc.title,
        description:    doc.description,
        fileType:       doc.fileType,
        pages:          doc.pages,
        fileUrl:        doc.fileUrl,
        chapterCount:   doc.chapters?.length ?? 0,
        totalChunks:    doc.chunks.length,
        className:      doc.className,
        term:           doc.term,
        subject:        doc.subject,
        uploaderRole:   doc.uploaderRole,
        uploaderName:   doc.uploaderName,
        approvalStatus: doc.approvalStatus,
        isPublic:       doc.isPublic,
        createdAt:      doc.createdAt,
      },
    });
  } catch (err) {
    if (fs.existsSync(localPath)) fs.unlink(localPath, () => {});
    console.error("uploadDocument error:", err);
    return res.status(500).json({ success: false, message: "Upload failed: " + err.message });
  }
};

// ── GET /api/documents ────────────────────────────────────────────────────────
// Query params:
//   shared=true              → public approved docs (teacher/admin materials)
//   uploaderRole=teacher     → filter by uploader role (combine with shared=true)
//   status=pending           → pending approval docs (admin only)
//   class, term, subject     → classification filters — applied to ALL modes
//   (no special param)       → own documents (userId === me)
export const getDocuments = async (req, res) => {
  try {
    const {
      shared, status,
      class: cls, term, subject,
      uploaderRole,
    } = req.query;

    const role = req.user.role;
    let filter = {};

    if (shared === "true") {
      // Public approved materials visible to everyone logged in
      filter = { isPublic: true, approvalStatus: "approved" };
      // Optionally restrict to a specific uploader role (e.g. teacher only)
      if (uploaderRole) filter.uploaderRole = uploaderRole;

    } else if (status === "pending") {
      // Pending approvals — admin only
      if (role !== "admin") {
        return res.status(403).json({ success: false, message: "Not authorized" });
      }
      filter = { approvalStatus: "pending" };

    } else {
      // Own documents — always scoped to the requesting user
      filter = { userId: req.user._id };
    }

    // ── Classification filters — applied in ALL modes ──────────────────────
    // These narrow results further regardless of shared/pending/own mode.
    // Frontend sends "class" param (not "className") to match this.
    if (cls)          filter.className = cls;
    if (term)         filter.term      = term;
    if (subject)      filter.subject   = subject;

    const docs = await Document.find(filter)
      .select("-extractedText -chunks")
      .sort({ createdAt: -1 });

    return res.json({ success: true, count: docs.length, documents: docs });
  } catch (err) {
    console.error("getDocuments error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch documents" });
  }
};

// ── GET /api/documents/:id ────────────────────────────────────────────────────
export const getDocument = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid document ID" });
    }

    const doc = await Document.findById(req.params.id).select("-extractedText -chunks");
    if (!doc) return res.status(404).json({ success: false, message: "Document not found" });

    // Only approved documents can be opened — except by an admin, who reviews them.
    if (!canOpenDocument(doc, req.user)) {
      const isOwner = doc.userId.toString() === req.user._id.toString();
      return isOwner
        ? res.status(403).json({ success: false, message: notApprovedMessage(doc) })
        : res.status(404).json({ success: false, message: "Document not found" });
    }

    return res.json({ success: true, document: doc });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch document" });
  }
};

// ── PATCH /api/documents/:id/approve ─────────────────────────────────────────
export const approveDocument = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid document ID" });
    }

    if (!userIsAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Only the admin can approve or reject documents." });
    }

    const { action, rejectionReason } = req.body;
    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ success: false, message: "Action must be 'approve' or 'reject'" });
    }

    const update = action === "approve"
      ? { approvalStatus: "approved", isPublic: true,  approvedBy: req.user._id, approvedAt: new Date(), rejectionReason: "" }
      : { approvalStatus: "rejected", isPublic: false, rejectionReason: rejectionReason || "Does not meet requirements" };

    const doc = await Document.findByIdAndUpdate(req.params.id, update, { new: true })
      .select("-extractedText -chunks");

    if (!doc) return res.status(404).json({ success: false, message: "Document not found" });

    return res.json({
      success: true,
      message: action === "approve" ? "Document approved and published." : "Document rejected.",
      document: doc,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Approval failed: " + err.message });
  }
};

// ── DELETE /api/documents/:id ─────────────────────────────────────────────────
export const deleteDocument = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid document ID" });
    }

    // Owners can delete their own documents; an admin can delete any document.
    const query = userIsAdmin(req.user)
      ? { _id: req.params.id }
      : { _id: req.params.id, userId: req.user._id };
    const doc = await Document.findOne(query);
    if (!doc) return res.status(404).json({ success: false, message: "Document not found" });

    await deleteFromCloudinary(doc.cloudPublicId || doc.filePath, doc.cloudResourceType || "image");

    await Promise.allSettled([
      FlashCard.deleteMany({ documentId: doc._id }),
      Quiz.deleteMany({ documentId: doc._id }),
      ChatHistory.deleteMany({ documentId: doc._id }),
      DocumentChapter.deleteMany({ documentId: doc._id }),
      deleteBank(doc._id),
    ]);

    await doc.deleteOne();
    return res.json({ success: true, message: "Document deleted" });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Delete failed" });
  }
};

// ── PUT /api/documents/:id ────────────────────────────────────────────────────
export const updateDocument = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid document ID" });
    }
    const { title, description } = req.body;
    const doc = await Document.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      {
        ...(title       !== undefined && { title: title.trim() }),
        ...(description !== undefined && { description: description.trim() }),
      },
      { new: true, select: "-extractedText -chunks" }
    );
    if (!doc) return res.status(404).json({ success: false, message: "Document not found" });
    return res.json({ success: true, document: doc });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Update failed" });
  }
};
