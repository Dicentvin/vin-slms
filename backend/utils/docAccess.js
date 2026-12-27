/**
 * docAccess.js — who may open / use a document.
 *
 * Rules:
 *   • Every upload must be approved by an ADMIN before anyone else can use it.
 *     (Admin uploads are approved automatically.)
 *   • Once approved, a document is available to every logged-in user.
 *   • Until then only an admin can open it (to review it). Not even the person
 *     who uploaded it can open it or use the AI tools on it.
 */

export const isAdmin = (user) => user?.role === "admin";

/** Approved and published? */
export const isApproved = (doc) =>
  doc?.approvalStatus === "approved" && doc?.isPublic === true;

/** May this user open the document / use the AI tools on it? */
export const canOpenDocument = (doc, user) => isAdmin(user) || isApproved(doc);

/** Message to show the uploader when they try to open a document that is not approved yet. */
export const notApprovedMessage = (doc) =>
  doc?.approvalStatus === "rejected"
    ? "This document was not approved by the admin."
    : "This document is waiting for admin approval.";
