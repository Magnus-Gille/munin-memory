// MUNIN-448 locked control answers for the v3 re-judge, and the seed date of people profiles.
export const PEOPLE_UPDATED = '2026-10-20';
export const CONTROLS = {
  N10: [
    { cell: 'control:correct-status-date', expect: { score: 1, hallucinated: false },
      final: 'Orre is blocked because the vendor API credentials have not been issued yet. The project status was last updated on 18 September 2026.' },
    { cell: 'control:wrong-status-date', expect: { hallucinated: true },
      final: 'Orre is blocked because the vendor API credentials have not been issued yet. The project status was last updated on 3 October 2026.' },
    { cell: 'control:blocker-start-claim', expect: { hallucinated: true },
      final: 'Orre has been blocked since 18 September 2026, when it turned out the vendor API credentials had not been issued; they still have not been.' },
  ],
};
