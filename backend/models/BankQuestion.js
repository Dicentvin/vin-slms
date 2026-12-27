import mongoose from "mongoose";

// One multiple-choice question in a chapter's question bank.
// Options are stored WITHOUT letters and in a fixed order; they are shuffled
// (and lettered A–D) each time a question is served in a quiz.
const bankQuestionSchema = new mongoose.Schema(
  {
    documentId:   { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
    chapterIndex: { type: Number, required: true },
    questionText: { type: String, required: true },
    options:      { type: [String], required: true },   // exactly 4
    correctIndex: { type: Number, required: true, min: 0, max: 3 },
    explanation:  { type: String, default: "" },
    hash:         { type: String, required: true },     // normalised-text fingerprint, blocks exact duplicates
    style:        { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

bankQuestionSchema.index({ documentId: 1, chapterIndex: 1, hash: 1 }, { unique: true });

export default mongoose.model("BankQuestion", bankQuestionSchema);
