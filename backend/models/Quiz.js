import mongoose from "mongoose";

const questionSchema = new mongoose.Schema(
  {
    questionText: { type: String, required: true },
    options: [String],
    correctAnswer: { type: String, required: true },
    explanation: { type: String, default: "" },
    bankId:      { type: mongoose.Schema.Types.ObjectId },   // set when the question came from the question bank
  },
  { _id: false }
);

const quizSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Document",
      required: true,
    },
    title: { type: String, required: true },
    questions: [questionSchema],
    totalQuestions: { type: Number, default: 0 },
    chapters:       [Number],   // chapter indexes this quiz was made from (empty = whole document)
    chapterLabels:  [String],   // their titles, for display
    source:         { type: String, enum: ["ai", "bank"], default: "ai" },
  },
  { timestamps: true }
);

export default mongoose.model("Quiz", quizSchema);
