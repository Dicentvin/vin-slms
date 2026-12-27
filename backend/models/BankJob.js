import mongoose from "mongoose";

// Progress of "build the question bank" for one chapter of one document.
const bankJobSchema = new mongoose.Schema(
  {
    documentId:   { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
    chapterIndex: { type: Number, required: true },
    chapterTitle: { type: String, default: "" },
    target:       { type: Number, required: true },        // wanted bank size for this chapter
    status: {
      type: String,
      enum: ["queued", "running", "paused", "done", "saturated", "error"],
      default: "queued",
    },
    generated:  { type: Number, default: 0 },              // new questions added by this job
    duplicates: { type: Number, default: 0 },              // questions rejected as repeats
    batches:    { type: Number, default: 0 },              // AI calls made (also picks the next passage/style)
    lastError:  { type: String, default: "" },
    createdBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

bankJobSchema.index({ documentId: 1, chapterIndex: 1 }, { unique: true });

export default mongoose.model("BankJob", bankJobSchema);
