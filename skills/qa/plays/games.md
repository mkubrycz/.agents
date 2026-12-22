# Games

Use the game's real input and rendering path. Read its project instructions and verification skill. Identify the intended target: desktop build, web game, emulator, simulator, or physical device. Identify the exact build, level or seed, save state, and controls. Include details in the result when they affect its interpretation or reproduction. Simulator results cover that simulator; hardware behavior remains unverified until observed on hardware.

## Prepare a reproducible session

- Identify the executable source of truth and its version metadata. Build and open that exact package. Documentation examples, recent-file lists, and preview packages can point at older or diagnostic builds. Record the working directory for tools that assume a particular repository layout.
- Establish save isolation before writes. A different build filename or copied project directory may still use the same bundle ID, profile, or save path. Confirm the engine's actual storage namespace, use a fresh test identity or supported disposable save, and verify that the normal save remains unchanged. Record every fixture-only change. If isolation is unavailable, block destructive or persistent checks while continuing safe checks.
- Choose one short journey with a known start and expected end. Existing rule tests support that journey. Tests with stand-in graphics, audio, storage, or input do not establish native presentation or save behavior. Diagnostic fixtures prove only the paths they actually exercise.

## Drive and observe

Record the mapping from host controls to game controls, including modifier chords. A keyboard key's label may differ from the device button it triggers. Check the mapping in the current simulator or controller configuration.

If the driver cannot hold two ordinary keys together, use a supported button-hold plus on-screen control gesture, or mark that chord BLOCKED. Sequential taps do not prove a simultaneous action.

For frame-polled input, record how long the key or button is held. Leave a released frame between repeated edge-triggered presses. Very short synthetic events or a burst without released frames may miss input or merge presses. Confirm one input and its resulting state before replaying a longer sequence. Use the tool's supported timing and state observations rather than adding arbitrary long sleeps.

Wait for the usable state after an entry animation, fade, or reset. A responding process or intermediate "Entering" screen is not readiness. Animated selection or a canvas-only UI may not expose a reliable accessibility state. Use the resulting screen, a suitable recording, or available read-only state evidence instead of inferring success from unchanged accessibility text or a still image of an animated selection.

## Select checks from the change

- Rules or campaign progression: set up a small position or level with a known legal action and expected outcome. Exercise it through actual controls. Check the board, score, turn, win/loss, or unlocked content. Add one rejected action when relevant.
- Input or timing: use the supported keys, controller, touch, or device controls. Check one press and relevant repeated, held, or simultaneous input. For an action chord, capture a case that needs the modifier and a control without it. Verify pause, resume, and focus changes when the changed behavior depends on them.
- Rendering: capture the actual frame at the intended resolution and scale. Inspect clipping, text, overlays, sprite placement, transitions, and readability on the target display. A successful build or a frame counter is not visual proof.
- Saves: perform the action in the isolated save, cross the relevant restart boundary, and read back both the UI result and available stored state. Distinguish restarting a level, reinitializing the game runtime, relaunching the host application, and rebooting hardware. Name the boundary actually tested. When the game separates settings, earned progress, and session-only access, test what should persist and what should disappear. Do not call password or debug access earned progression or proof that a level is solvable. Corruption and reset checks need disposable data.
- Performance: run a representative scene and record the device, workload, measurement window, and observed frame-time or memory results. Compare equivalent runs. Do not infer device performance from a simulator.
- Audio: exercise the actual cue or transition and capture output when supported. File presence or an active mixer does not prove audibility. Sound on a physical appliance needs observation on that output.

## Evidence and stopping

Observe the input and resulting frame or state. Retain captures, traces, input sequences, and fixture identifiers only when they serve diagnosis, comparison, delivery, or handoff, or when the user or project requires them. Separate rule correctness, visual correctness, and hardware confirmation. A screenshot can prove a position but usually cannot prove input latency or sound.

Open retained captures before delivery. Verify their actual image format, resolution, and visible state, and use matching filename extensions. Record simulator display scaling. For exact pixel comparisons, use a lossless framebuffer or engine export. A compressed, scaled UI screenshot supports visual inspection but cannot prove native pixel equality.

For each verdict, identify its evidence level: model or stand-in test, native simulator journey, or physical-device observation. Confirm input delivery and the completed transition before classifying a native failure. A tool that missed the input is a testing obstacle. Explain a failed driving attempt when it affects the conclusion, and use a narrow replay to distinguish it from a game defect.

Clean up only test processes and fixtures created by the run. Preserve existing evidence and any new material selected for retention. Do not sideload, flash, reset a device, replace a real save, or publish a build without authorization for that action. Report hardware-only checks as BLOCKED when the hardware or human observation is unavailable.
