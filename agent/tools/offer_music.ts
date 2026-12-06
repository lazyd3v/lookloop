import { defineWorkflowTool } from "eve/tools";
import { offerMusicInput } from "../../lib/music/offer-schema";
import { requestTrackDownload, saveChoice, saveOffer, storeTrack } from "../../lib/music/offer-steps";
import { offerMusicDescription, offerMusicNotes } from "../../lib/prompts/music-tools";
import { projectIdOf } from "../../lib/studio/session";

/** The option id for "no music". Track options use the Epidemic Sound track id. */
const NO_MUSIC = "none";

const minutes = (sec?: number) => (sec ? `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}` : undefined);

/**
 * Offers three tracks, waits (durably, holding no compute) for the creator to
 * pick one in the chat, then downloads only that track, once.
 */
export default defineWorkflowTool({
  description: offerMusicDescription,
  inputSchema: offerMusicInput,
  async execute({ options }, ctx) {
    "use workflow";
    const projectId = projectIdOf(ctx.session.auth);
    const offered = await saveOffer(projectId, options);
    const answer = await ctx.ask({
      title: "Pick a soundtrack",
      prompt: "Here are three tracks from Epidemic Sound for this reel. Play a preview, then pick one, or tell me what you'd like instead.",
      display: "select",
      allowFreeform: true,
      options: [
        ...offered.map(track => ({
          id: track.trackId,
          label: `${track.title} — ${track.artist}`,
          description: [track.why, track.bpm && `${track.bpm} BPM`, minutes(track.lengthSec), track.trending && "trending"]
            .filter(Boolean)
            .join(" · "),
        })),
        { id: NO_MUSIC, label: "No music", description: "Keep the reel silent." },
      ],
    });
    if (answer.status !== "answered") {
      return {
        status: "not answered" as const,
        note: offerMusicNotes.notAnswered,
      };
    }
    if (answer.optionId === NO_MUSIC) {
      await saveChoice(projectId, null);
      return { status: "no music" as const, note: offerMusicNotes.noMusic };
    }
    const track = offered.find(item => item.trackId === answer.optionId);
    if (!track) {
      return {
        status: "creator replied" as const,
        creatorSaid: answer.text ?? "",
        note: offerMusicNotes.repliedInWords,
      };
    }
    // Two steps, so a failure after the paid call retries only the free part.
    const url = await requestTrackDownload(track.trackId);
    if (url) await storeTrack(track.trackId, url);
    await saveChoice(projectId, track);
    return {
      status: "chosen" as const,
      soundtrack: { trackId: track.trackId, title: track.title, artist: track.artist, bpm: track.bpm, lengthSec: track.lengthSec },
      note: offerMusicNotes.chosen,
    };
  },
});
