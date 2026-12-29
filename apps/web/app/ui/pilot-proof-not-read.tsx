/** PILOT-PROOF: words shown with a finished Final Check whose saved run couldn't read a proof file the builder added.
 * They come from the saved run (notRead), never from a second read that could fail quietly. */
export const PILOT_PROOF_NOT_READ = "The proof photo added to this job was not read by the Final Check. It only shows that the stage was reached.";

/** Codex outside review BA11: a finished check with findings that couldn't confirm it read every file still says so. */
export const PILOT_PROOF_NOT_SURE = "The Final Check couldn't confirm it read every file. Check your notes, messages and photos before you send the bill.";
