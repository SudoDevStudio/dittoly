-- Notifications reach a member's linked Telegram and WhatsApp chats too (they can turn it off).
ALTER TABLE members ADD COLUMN notify_chat boolean NOT NULL DEFAULT true;

-- Which chat a notification already went to, so a retried delivery does not send it twice.
CREATE TABLE chat_notification_deliveries (
  notification_id  bigint NOT NULL,
  device_id        uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  sent_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, device_id)
);
