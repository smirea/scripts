export const inboxes = ["email-save", "spam", "chat"] as const;
export type Inbox = (typeof inboxes)[number];
