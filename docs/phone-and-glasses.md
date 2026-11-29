# Phone, glasses and chat apps

Give Dittoly commands from your phone, or from Meta glasses paired to it, without installing an app:

- "Run release notes for 2.4"
- "How did the release go?"
- "What's waiting for me?"
- "Approve it"

## Connecting a phone

1. In Dittoly on your computer, open **My credentials → Phone, glasses & chat apps** and choose **Connect a phone**.
2. Scan the QR code with the phone's camera. The page that opens is the phone's command page (`/m`).
   - The code works **once**, for **2 minutes**.
   - It sits in the link's `#` part, so it never reaches server logs, and the page removes it from the address bar.
3. The phone is now connected for **30 days**. It is listed under *Phone, glasses & chat apps*, where you (or an admin) can **Disconnect** it at any time.

**The phone must be able to open Dittoly's address.**
- `127.0.0.1` or `localhost` only works on the computer itself. Start Dittoly with `npm start -- --host=0.0.0.0` (or `HOST=0.0.0.0` in `.env`): the QR code then uses the computer's network address, even if the portal is open on localhost. Or use a tunnel. The phone must be on the same network. The pairing screen warns when the code cannot work.
- **Voice needs https.** Browsers only let a page use the microphone on https (or localhost). On a plain-http address the phone page still works, but you type, or use the keyboard's dictation.

### Install it as an app, and get notifications

The phone page can be installed and send notifications (Web Push), with no app store and no chat app:

1. **Install it.** Android (Chrome): the browser offers *Install app*, or menu → *Add to Home screen*. iPhone (iOS 16.4 or later): Share → **Add to Home Screen**.
2. **Connect the installed app.** An app on an iPhone's Home Screen keeps its own sign-in, apart from Safari, so connect it there: under the QR code, Dittoly shows a code like `K7Q4-MZ9T-X2AB`; type it in the app (*Or type the code shown under it*). It works once, for 2 minutes, and a few tries a minute.
3. **Turn on notifications** in the app. The phone asks for permission.

Then the phone is told what you would see in the portal's inbox: a run that finished, failed or paused, a sign-off or a form waiting for you, a teammate's request.
- **A sign-off** comes with **Approve** (Android and desktop) as well as **Open**: Approve signs it off as you, with the same checks as the portal, from this phone only, for 12 hours. On an iPhone, notifications have no buttons: tapping one opens the app with **Yes / No** waiting.
- Each message is a sentence, never run data. It is encrypted to the phone's own keys (RFC 8291) and signed with the organization's key (VAPID, RFC 8292), so the push service in between (Google, Apple, Mozilla or Microsoft) can neither read nor forge it.
- Turn it off in the app (*Notifications on · Turn off*), or for all your phones under **My credentials → Notifications**. Disconnecting the phone stops it too.

**Needs:** Dittoly on **https** (browsers allow notifications only there), and the server able to reach the push services: `fcm.googleapis.com` (Chrome, Android, Edge on Android), `web.push.apple.com` (Safari), `updates.push.services.mozilla.com` (Firefox) and `*.notify.windows.com` (Edge on Windows). Dittoly sends only to these, never to another address a phone gives. The organization's push key is made once, kept encrypted, and shared by all its servers.

## What a phone can do

A phone's session is separate from your browser session and limited to commands. It cannot:
- see credentials;
- change Flows or modules;
- connect more phones;
- open the rest of the portal.

| Command | What happens |
|---|---|
| Run a Flow | Starts any approved Flow you can run, with your own access. Missing inputs are asked for. |
| Run status | Says how a run is going, or why it is waiting or paused. Runs started from the phone are followed: it says when they finish or need you. |
| What's waiting | Reads out your sign-offs, forms to fill in, and teammate requests. |
| Answer a form | Fills in a run's input step. |
| Approve or reject | Signs off an approval step, or answers a teammate's delegation request. The usual rules apply: on a shared server, nobody approves their own run. |

**Anything that changes something waits for your yes.** The phone says exactly what it will do ("Run Release notes with release 2.4. Say yes to go ahead, or no.") and you answer by voice or tap.
- A proposal is only valid on the same phone.
- It expires after 2 minutes.
- It counts once.
- Saying something else cancels it.

## How commands are understood

The organization's AI (the one an admin configured) reads what you said, along with the lists of things you may act on right now:
- the Flows you can run;
- your recent runs;
- the sign-offs, forms and requests waiting for you.

It proposes one action. The server then:
- checks that every id is in those lists;
- checks the inputs against the Flow;
- asks for anything missing instead of guessing.

The transcript is passed to the AI as data. Without an AI configured, the phone page answers that no AI provider is set up.

## Meta glasses

Pair the glasses with your phone as usual. While they are the phone's headset:
- you speak into the **glasses' microphone** after tapping the microphone button on the phone page;
- replies are read aloud through the **glasses' speakers**;
- the **Speak** switch on the phone page turns spoken replies off.

This uses the glasses as a Bluetooth headset, which works with any Meta glasses and needs no Meta developer access.

Meta's own developer toolkit, the Wearables Device Access Toolkit, is not used. As of mid-2026 it was in developer preview:
- native apps could use the camera;
- Ray-Ban Display glasses could run web apps.

As far as we know, "Hey Meta" cannot start third-party commands. Speech recognition in the browser is still partly supported (Chrome on Android, Safari on iOS 14.5+); where it is missing, the phone page offers the text box.

## Ray-Ban Display

On a small, roughly square screen (for example the 600×600 display of Meta Ray-Ban Display glasses), or with `?display=glasses` in the address, the phone page switches to a heads-up layout:
- black background (black is see-through on these displays) and large, bright text;
- only the latest reply, and **Yes / No** when something waits for your yes; nothing scrolls;
- the buttons are reached with the arrow keys and pressed with Enter, which is how the glasses' controls reach web pages;
- **What's waiting** and **Last run** work without the AI.

Speak and type on the phone; the glasses show the answer and take the yes. What we built on is Meta's description of its Web Apps developer preview (May 2026: HTML/CSS/JS loaded by URL, a 600×600 display, arrow-key style navigation, no microphone for web apps), read from secondary sources because Meta's developer pages could not be opened from the build environment. **It has not been tried on real glasses**; how a web app on the glasses is opened and signed in may differ.

## Telegram and WhatsApp

The same commands work in a private chat with the organization's bot, with the same rules: the organization's AI proposes one action, and anything that changes something waits for **Yes** (a button, or typing yes).

1. On **My credentials → Phone, glasses & chat apps**, choose **Connect Telegram** or **Connect WhatsApp**.
2. Open the link it shows:
   - **Telegram:** `t.me/<bot>?start=<code>`, then press *Start*.
   - **WhatsApp:** a `wa.me` link that opens a chat with the business number and the message `link <code>`; send it.
3. The code works once, for 10 minutes. The chat is now linked to you for 30 days, listed with your devices, and can be disconnected there, or by sending `unlink`.

Runs started from the chat are followed: the chat is told when they finish, or when they wait for a sign-off, a form or a teammate. Group chats are refused. Each chat is linked to one person; linking it again replaces the earlier link.

### Notifications and sign-offs in the chat

A linked chat also gets the person's notifications, whatever started the run (the portal, a schedule, a watch, a Flow URL): a run that finished, failed or paused, a Flow version to approve, a teammate's request, and the rest of what the portal inbox shows. Each message is a sentence and a link, never run data.

- **A sign-off** (an approval step waiting for you) comes with **Yes / No**. **Yes** approves it as you, with the same checks as the portal (on a shared server, nobody approves their own run). **No** leaves it waiting. The Yes stays good for 12 hours.
- **A teammate's request** to run an action with your account comes with the same **Yes / No**.
- A Flow version to approve only links to the portal: approving one needs its review page.
- Turn it off under **My credentials → Notifications** (*Message my linked Telegram and WhatsApp chats*). **Send a test** next to *Connect* checks that messages reach you.

### Setting it up (admins)

On the **Admin** page, **Chat apps**. Keys are stored encrypted and never shown again; a setting there takes precedence over the server's `.env`, applies without a restart, and reaches the organization's other servers within a minute. **Remove** goes back to the `.env` settings, if any.

- **Telegram** (free): create a bot with @BotFather and paste its token; Dittoly checks it with Telegram before keeping it. The server reads the bot by long polling, so it needs no public address, but only **one** server may read a bot, and the bot must have no webhook. (Or `DITTOLY_TELEGRAM_BOT_TOKEN`.)
- **WhatsApp** (WhatsApp Business Platform, Cloud API; **Meta charges per message**, see [Meta's pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)): the organization's own Meta app and business number. Enter the phone number ID, the business number, a permanent access token, the app secret, a verify token (any long random text) and optionally the Graph API version (default `v27.0`). In the Meta app (WhatsApp → Configuration), set the callback URL the card shows (`https://<your server>/channels/whatsapp`) with that verify token, and subscribe to `messages`. The server must be on a public https address. Deliveries are accepted only with a valid `X-Hub-Signature-256` for the app secret. (Or the `DITTOLY_WHATSAPP_*` variables.)
  - **The 24-hour window.** Meta accepts a normal message only within 24 hours of the person's last message. After that, a notification goes as a **template**: create a *utility* template whose body has one parameter (for example `Dittoly: {{1}}`), and name it on the card once Meta approves it (or `DITTOLY_WHATSAPP_TEMPLATE`). Templates carry no buttons, so a sign-off then says to reply *yes*: a typed yes answers it the same way. Without a template, those notifications are not sent to WhatsApp (the portal and the other channels still have them).
  - **Usernames.** People who use a WhatsApp username have no phone number in Meta's messages; Dittoly knows each person by their business-scoped user ID (BSUID) and answers to it.

Checked against Telegram's Bot API 10.5 (22 November 2026) and Meta's WhatsApp Cloud API documentation (November 2026, Graph API v27.0), and tested against stand-ins of both; **not yet tried with a real bot or number.**

What goes where: the text of your messages goes to the chat provider (Telegram or Meta) and, to understand it, to the organization's AI. Dittoly sends replies as short sentences, never run data.

## Security notes

- Pairing codes and device tokens are random. Only their SHA-256 hashes are stored.
- Device sessions are httpOnly cookies and, like browser sessions, need the CSRF header for writes.
- Pending actions are stored encrypted and are covered by master-key rotation.
- Commands are rate-limited to 30 a minute per phone.
- Pairing, revoking and every confirmed action are recorded in the audit log.
