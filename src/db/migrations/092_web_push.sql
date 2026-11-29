-- Web Push to connected phones. A phone (a device) gives the address its browser's push service
-- gave it, with the keys the message is encrypted to; one device may have one subscription per browser.
CREATE TABLE push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id   uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  endpoint    text NOT NULL UNIQUE,
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_ok_at  timestamptz
);
CREATE INDEX push_subscriptions_device ON push_subscriptions (device_id);

-- Members can turn push messages to their phones off.
ALTER TABLE members ADD COLUMN notify_push boolean NOT NULL DEFAULT true;

-- A short code to type, next to the QR code: an app installed on an iPhone's Home Screen keeps its own
-- cookies, apart from Safari, so it is connected by typing the code rather than by the camera.
ALTER TABLE device_pairings ADD COLUMN short_code_hash text UNIQUE;
