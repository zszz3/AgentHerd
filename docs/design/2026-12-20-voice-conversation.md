# One-shot voice input in the desktop pet

Draft for review, 2026-12-20. The owner can dictate one message to the Herder and receive the usual text reply. Each recording is a single input action in the existing chat.

[Feature issue #258](https://github.com/zszz3/AgentHerd/issues/258) requested desktop transcription. The maintainer deferred implementation pending a broader voice design. This draft asks whether a smaller first step is worth taking. It also proposes preserving the text draft on recognition failure. The issue proposed sending an audio file with a note instead.

## Smallest useful version

First try operating-system dictation with the pet text field focused. If it inserts editable text reliably on the target machines, the owner can send a spoken message using the existing button, with no app-owned recorder or recognition model. Verify this in the packaged app. The flow below is the smallest proposed version with a visible microphone button in the pet itself.

## Owner experience

1. Hold the microphone button in the pet chat and speak. Show when recording is active. On first use, ask for microphone access and clearly indicate when the owner can start speaking.
2. Release to stop the microphone and transcribe the clip. Insert the result at the cursor in the draft, preserving any text the owner already typed.
3. The owner can correct the transcript and press the existing Send button. This uses the ordinary text path, so a misheard project name or command can be fixed before the Herder acts.
4. The Herder replies in writing in the same conversation. The next recording starts only when the owner presses the microphone again.

Escape or closing the chat discards an unfinished capture or transcription. Silence, denied permission and recognition failure leave the original draft available for typing. Show the reason beside the input. Approval cards keep their existing decision controls.

## Proposed implementation

Start with one local, short-clip recognizer. Evaluate a Mandarin/English model with sherpa-onnx before selecting it for packaging. The project supports offline recognition and Node.js. Model size, license, mixed-language accuracy and release-to-draft latency still need verification. [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).

Capture audio only in the trusted pet window after an owner gesture. Release the microphone on stop, cancellation or window closure. Keep recognition off the UI thread, keep the clip in memory and discard it when recognition ends. Ignore results for a cancelled recording. Only Send submits text through the existing chat flow. [Pet conversation](../adr/0073-the-pets-conversation-looks-like-a-chat.md), [Electron permissions](https://www.electronjs.org/docs/latest/api/session#setpermissionrequesthandlerhandler).

## Acceptance checks

- Dictate a Chinese request containing an English branch name. Correct it, send it once, and verify that the Herder receives exactly the edited text and replies in writing.
- Release the button and wait without sending. Verify that recording stops and the Herder receives nothing.
- Cancel during recording and during transcription. Verify that a late result leaves the draft alone. Check silence and denied permission with text already in the draft.
- Try the packaged app on Windows and macOS. Record the model download size and time from release to editable text for a ten-second clip. Check that capture leaves no audio file or transcript log.

These checks are proposed. The recognizer has not been tested in AgentHerd. Implementation requires an approved Feature Issue.
