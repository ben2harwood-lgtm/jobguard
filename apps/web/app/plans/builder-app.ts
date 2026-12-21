/** The builder's own app (local V2 or the pilot). Prices aren't approved, so it shows none and links to none (F-1). */
export const inBuilderApp = () => process.env.JOBGUARD_LOCAL_V2 === "1" || process.env.JOBGUARD_ENV === "pilot_no_charge";
