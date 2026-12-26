# Five-person workspace pilot

Use two fixture repositories and five personal keys. Assign one participant each to Claude Code,
Cursor, GitHub Copilot, Codex and Gemini CLI. Record the client versions and repeat the rounds on the
same commits. Keep credentials, source payloads and conversation transcripts out of the measurement file.

1. **Overlap.** Have one participant hold `api/src/shared.ts`, then have two teammates request it in order.
   Have a fourth edit `web/src/shared.ts` while the API file is held. Release the API file. Verify that the
   oldest waiter receives the offer and the unrelated web edit proceeds. Repeat with an expired offer.
   Record time from queue join to successful reservation.
2. **Handoff.** Send an API task to the web repo. Have the fifth participant take it and save a
   continuation card. Reassign it and resume from a different client. Check that the incoming participant
   can find the goal, branch, next step and reported tests without the original conversation.
3. **Measure.** Repeat with coordination disabled on the same fixtures to compare rework. Record time spent
   repeating edits or investigating conflicts. Count warnings on paths or functions confirmed to be disjoint.
   Record `null` for any metric you did not measure and `0` for an observed zero.

Use a separate observation file for each coordinated and baseline round. Save one row per participant
and scenario. Example shape:

```json
[{"participant":"member-1","client":"codex","scenario":"handoff","waitMs":null,"reworkMinutes":null,"falseWarnings":null}]
```

Run `npm run build` first. Use `node scripts/workspace-pilot.mjs --report observations.json` for medians,
totals and missing counts, or `node scripts/workspace-pilot.mjs --scripted` for the local five-session control.
The scripted control measures Hub behavior. Collect native-client observations before drawing conclusions
about editor behavior or team time savings.
