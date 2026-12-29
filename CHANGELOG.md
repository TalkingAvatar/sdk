# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `model` on `LiveAvatar.start`: `"realx-1.0"` picks realX 1.0 (1280×720), our latest model, for every stock avatar and
  your custom realX avatars. Pass it: left out, the session runs on the older model (832×468) as before, kept only for
  existing integrations.
- `expressivity` on `LiveAvatar.start` (with `model: "realx-1.0"` only): how much expression the avatar shows, from 0 to 1
- `orientation` on `LiveAvatar.start` (with `model: "realx-1.0"` only): `"portrait"` streams upright 404×720 video, the middle of the landscape video
  (default 0.5). `start` throws if it's out of range, or given without `model: "realx-1.0"`.
- `pushUserAudio(pcm, { sampleRate })` (realX 1.0 only, optional): your user's microphone audio, so the avatar listens
  and reacts with expressions while they talk. Sent once the server says it listens (`listens`). Never played, never stored: it's only held in memory to animate the avatar in real time.

## [0.2.0] - 2026-12-24

### Added

- `timeoutMs` on `LiveAvatar.start` (default 30 s): if the avatar isn't live by then, `start` closes the connection
  and rejects with a `LiveAvatarError` with code `0`. Before, `start` could wait forever, and a session that went live
  after your code had stopped waiting kept running, and billing, until it was closed.

## [0.1.0] - 2026-11-02

Realistic Avatars move to their own package. Until now they shipped inside the open-source
`@interviewflowai/talking-avatar` (0.1.3 to 0.2.0), which is now only the free 3D lip sync.

To upgrade, install `@talkingavatar/sdk` and change the imports; the API is unchanged:

- `@interviewflowai/talking-avatar/server` → `@talkingavatar/sdk/server`
- `@interviewflowai/talking-avatar/live` → `@talkingavatar/sdk/live`

### Added

- `metadata` on `createAgentLink`: your own data for the link (such as who it's for), sent with the tool calls and
  the post-call webhook of its calls as `call.link.metadata`, and returned on each link.

### Changed

- `pushAudio`'s `playAtMs` (LiveKit, playing the voice yourself): send the audio ~200 ms before it's heard (was ~400 ms).
