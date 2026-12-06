// Fields in Matrix message content, including the relation on stored drafts.
export type Mentions = {
  user_ids?: string[];
  room?: boolean;
};

export type EventRelation = {
  rel_type?: string;
  event_id?: string;
  key?: string;
  is_falling_back?: boolean;
  'm.in_reply_to'?: { event_id: string };
};
