---
number: 108
title: Design a Live Captioning Platform
summary: Turn live speech into low-latency captions with revisioned text, media-clock alignment, and scalable delivery.
category: Media systems
date: "December 27, 2026"
readTime: 14 min read
scale: 50K active audio tracks · 2M concurrent viewers
---

## Understanding the Problem

A broadcaster wants captions to appear while a speaker is talking. The first available text may be wrong because a speech recognizer has heard only part of a sentence. Waiting for every sentence to finish improves stability but leaves viewers behind the conversation. The platform must produce useful drafts quickly, revise them predictably, and give players a time reference for displaying each caption.

The viewer and the recognizer may experience different network delays. If a caption arrives at a server three seconds after its audio was recorded, that fact alone says nothing about where it belongs in a viewer's playback. Captions carry timestamps from the media timeline so a live player, a delayed viewer, and a recording can each use the same cue.

### Core Functional Requirements

- Accept a live audio track and stream provisional and finalized captions.
- Synchronize caption cues with playback using source media timestamps.
- Let viewers reconnect and recover recent caption state.
- Offer a finalized caption track for recording playback.
- Expose interruptions and support changes to the selected language.

### Core Non-Functional Requirements

- Target a first visible draft within 1.5 seconds at p95 from the start of an audible phrase under normal conditions.
- Bound audio buffering and isolate overloaded tracks.
- Prevent a stale recognition worker from overwriting newer output.
- Support 50,000 concurrent source tracks and two million concurrent viewers.
- Measure latency, missing coverage, and caption quality separately.

### Below the Line (Out of Scope)

The first version handles one selected spoken language per track. Human editing, translation, speaker identification, and training speech models are separate projects.

## The Set Up

### Planning the Approach

Start with one ingest session, one streaming recognition worker, and a player that can render revisions. Establish the media timestamp contract before adding more recognizers or delivery protocols. The publisher owns the audio timeline. The session service assigns a new timeline epoch when the publisher restarts or signals a discontinuity. Recognition workers carry that epoch along with each update.

Keep the live and recording paths on the same caption contract. The live path sends provisional text for responsiveness. The recording path materializes finalized segments, ordered by media time, after the event ends. Preserve the distinction so watching a recording never replays the recognizer's intermediate guesses.

## Back-of-the-Envelope Estimation

Assume 50,000 simultaneous source tracks and an average compressed audio bitrate of 32 kilobits per second. Audio ingress is roughly 1.6 gigabits per second before protocol overhead and regional replication. A ten-second buffer holds about 2 GB of compressed audio fleet-wide. Worker memory also includes decoded audio, model state, and request bookkeeping. Measure those separately before sizing the worker pool.

At two caption updates per second for each of two million viewers, delivery peaks around four million messages per second before batching. With 250-byte serialized updates, that is roughly 1 GB per second of response payload. Finalized cues are less frequent than drafts. The delivery service can coalesce consecutive drafts for the same segment within a small time budget while retaining final cues. This reduces fanout without increasing recognition compute.

## High-Level Design

```mermaid
flowchart LR
    A[Audio publisher] --> I[Regional audio ingress]
    I --> W[Streaming recognition workers]
    S[Session coordinator] --> W
    W --> C[Caption sequencer]
    C --> L[Recent caption events]
    L --> F[Regional fanout]
    F --> P[Live players]
    C --> R[Finalized cue store]
    R --> E[Recording caption export]
```

Audio ingress authenticates publishers and preserves media timestamps. Recognition workers consume ordered audio and emit caption candidates. The sequencer validates worker ownership and accepts caption revisions. Regional fanout relays the same event to multiple viewers. A final cue is persisted with a durable event record before publication, allowing the recording export and live feed to recover from a process restart.

## API and State

| Record | Important fields |
| --- | --- |
| Caption track | Broadcast ID, language, active timeline epoch, current worker generation |
| Audio packet | Track, timeline epoch, packet sequence, start media timestamp, duration |
| Cue update | Track, epoch, segment ID, revision, start and end times, text, final flag |
| Delivery checkpoint | Track, epoch, last published sequence, recent cue snapshot reference |

A player subscribes to the caption track and optionally supplies its last event sequence. The service replies with retained updates or a snapshot of the recent cue window followed by newer events. Snapshot and replay share a cut sequence so a reconnect cannot skip an update committed during the snapshot read. Viewers who rewind beyond retained live history query finalized cues by playback timestamp.

The provisional payload carries the complete current text for a segment, so a player that misses one draft can still render the next. A player accepts only newer revisions for each segment. A final update freezes that segment in the live feed. An optional editorial correction in a later product version would be a separate, explicitly versioned operation.

## Potential Deep Dives

Trace a partial sentence whose meaning changes with its final words, a worker crash while that sentence is being recognized, and two viewers who are watching the same broadcast at different playback offsets. Each case makes a separate contract visible. Drafts can change, committed cues survive recovery, and display follows media time.

## Streaming Recognition and Timing

Send small audio frames to a streaming recognizer and keep recognition context local to a worker for the lifetime of a session. A voice activity signal can help identify phrase boundaries. Also enforce a maximum provisional segment duration so continuous speech can be split into manageable cues. A stricter boundary policy tends to make revisions less frequent but can delay completion.

For example, a recognizer first emits “send the draft on” for segment 31 and later revises it to “send the draft on Friday.” Both messages update one display region. The last version has an end timestamp derived from the consumed audio. The player can show the current provisional text while its playhead is within the segment and move completed text into a caption history.

Track media time using timestamps from the stream. Capture ingest wall-clock timestamps separately for operational latency. A player on a ten-second presentation delay buffers captions and displays them as its playhead reaches their cue times. An interactive viewer close to the live edge may receive cues late. The player can show a late cue within a short grace period or retain it only in history if its display window has passed. Test the policy with seeking and source restarts.

## Fanout and Backpressure

The recognizer runs once per audio track, while the system fans out output independently of compute. Partition fanout by track and region, then replicate popular streams through several gateway instances. Each gateway maintains one upstream feed per active track and multiplexes it across local viewers.

Use bounded queues at every network hop. Under pressure, coalesce provisional revisions for a segment and preserve final cues when possible. Disconnect a persistently slow client with a resumable cursor. Scale recognition workers using active audio time and observed processing lag. A queue that holds several minutes of audio might eventually produce complete text, but it cannot meet a live caption deadline. Drop expired audio with an explicit gap marker and surface missing coverage.

## Reliability and Failure Recovery

Fence worker writes against the generation recorded for the active track. On reassignment, a replacement worker replays a bounded window of audio and treats already finalized media ranges as committed. The sequencer clears or supersedes drafts left by the previous generation. The replacement starts publishing after the last committed boundary, using earlier audio only as recognition context. If audio from that boundary is unavailable, publish a gap and resume at the next available timestamp.

Make final cue writes idempotent on track, epoch, and segment ID. Commit the cue and its delivery record together. If a worker or relay crashes after commit, replay publishes the existing cue and consumers deduplicate it. Keep the final store independent of the short-lived viewer replay cache so a missing cache entry cannot erase the recording track.

Track first-draft latency, finalization lag, correction frequency, audio gaps, and coverage by language. Measure recognition accuracy separately against reviewed samples. Test a timestamp reset, a delayed final event following a newer epoch, dropped draft updates, and a worker crash immediately after final cue commit. Load test one popular broadcast separately from many small streams, since their fanout and recognition bottlenecks differ.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Publish draft revisions | Makes live captions visible sooner | Text can change while being read |
| Align to media timestamps | Supports delayed playback and recordings | Clients need epoch and seek handling |
| Keep short audio replay buffers | Recovers common worker interruptions | Longer interruptions leave a coverage gap |
| Coalesce fanout updates | Reduces load for popular streams | Drafts can arrive less frequently |

In an interview, follow one sentence across audio ingest, draft rendering, worker failure, and recording export. Explain what the player displays while the system recovers and how the final cue keeps the same media-time meaning for every viewer.
