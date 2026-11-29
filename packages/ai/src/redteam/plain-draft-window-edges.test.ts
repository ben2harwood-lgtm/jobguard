import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCaptureFixture, plainDraft } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { oldDraft, oldCapture, oldReader, outcome, expectHistoricalOutcome, type OracleException } from "./plain-draft-oracle.js";

// Fix A (review thread 4728675671): scope retention removes six historical exceptions.
// B6's room/description/following-work boundaries, recorded as exact bb3dd576 replacements.
const exceptions = JSON.parse(readFileSync(new URL("./plain-draft-window-edges.exceptions.v1.json", import.meta.url), "utf8")) as OracleException[];
const exceptionsById = new Map(exceptions.map(exception => [exception.id, exception]));


const details = (length: number) => 'materials labour protection disposal and access '.repeat(20).slice(0, length - 1).trimEnd().padEnd(length, ' ');
const cases = [
  ['replacement amount crosses former window', 'Fit door £200, actually ' + details(394) + 'four hundred pounds, paint wall £300'],
  ['total cue beyond former window', 'Fit door £200, £1500 including ' + details(419) + ' for the whole job'],
  ['separator leading whitespace', 'Fit door £200,' + ' '.repeat(420) + 'paint wall £300'],
  ['separator leading invisible characters', 'Fit door £200, ' + '\u200b'.repeat(399) + 'paint wall £300'],
  ['work verb split by invisible characters', 'Fit door £200, pa' + '\u200b'.repeat(399) + 'int wall £300'],
  ['woodwork cue with long spacing', 'Fit door £200, woodwork' + ' '.repeat(420) + 'in gloss £300'],
  ['timing cue with long spacing', 'Fit door £200, should' + ' '.repeat(420) + 'take two days, paint wall £300'],
  ['overall price with long spacing', 'Fit door £200, about' + ' '.repeat(420) + '£1500, paint wall £300'],
  ['correction cue with long spacing', 'Fit door £200, make' + ' '.repeat(420) + 'that £400, paint wall £300'],
  ['em dash correction beyond invisible characters', 'Fit door £200—' + '\u200b'.repeat(420) + 'actually £400, paint wall £300'],
  ['approx decimal with long spacing', 'Fit door approx.' + ' '.repeat(420) + '£200, paint wall £300'],
  ['room-only clause has trailing words beyond window', 'Fit door £200, actually. Kitchen' + ' '.repeat(420) + 'details. Paint wall £300'],
  ['continuous speech verb beyond whitespace', 'Fit door £200' + ' '.repeat(420) + 'paint wall £300'],
  ['disposal cue with long spacing', 'Remove door £200 and take' + ' '.repeat(420) + 'it away, paint wall £300'],
  ['supply and fit verb obscured by format characters', 'Supply and ' + '\u200b'.repeat(420) + 'fit door £200, paint wall £300'],
  ['context room prefix with long spacing', 'Fit door £200, in the kitchen' + ' '.repeat(420) + 'paint wall £300'],
  ['context room fillers beyond window', 'Fit door £200, in the kitchen ' + 'then '.repeat(90) + 'paint wall £300'],
  ['token ending at window is not a verb', 'Fit door £200, ' + ' '.repeat(394) + 'painting wall £300'],
  ['replacement amount starts beyond former window', 'Fit door £200, actually ' + details(600) + 'four hundred pounds, paint wall £300'],
  ['astral format characters keep source offsets', 'Fit door 🛠️ £200, ' + '\u{E0100}'.repeat(205) + 'paint wall £300'],
  ['total flag cannot cross a clause separator', 'Fit door £200, £1500 including ' + details(419) + ', for the whole job'],
] as const;

// Recorded by executing git-show bb3dd576 parser/reader sources after rebuilding core dist.
// Long source strings are expressed as exact slices; no expected output comes from the repaired parser.
const expectedDrafts = [
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 437),
        start: 0,
        correction: text.slice(0, 437)
      },
      {
        value: "paint wall £300",
        start: 439
      }
    ],
    corrections: [
      {
        value: text.slice(0, 437),
        start: 0,
        correction: text.slice(0, 437)
      }
    ],
    notes: [],
    title: {
      value: text.slice(0, 200),
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      }
    ],
    corrections: [],
    notes: [
      "You said “£1500 including materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access ”. Add a price to each line, or put it on one line."
    ],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: "paint wall £300",
        start: 434
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: text.slice(15, 429),
        start: 15
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: text.slice(15, 429),
        start: 15
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: text.slice(15, 456),
        start: 15
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 454),
        start: 0
      },
      {
        value: "paint wall £300",
        start: 456
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200, should",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: "paint wall £300",
        start: 447
      }
    ],
    corrections: [],
    notes: [
      "You said “about                                                                                                                                                                                                                                                                                                                                                                                                           ”. Add a price to each line, or put it on one line."
    ],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 448),
        start: 0,
        correction: text.slice(0, 448)
      },
      {
        value: "paint wall £300",
        start: 450
      }
    ],
    corrections: [
      {
        value: text.slice(0, 448),
        start: 0,
        correction: text.slice(0, 448)
      }
    ],
    notes: [],
    title: {
      value: "Fit door £200, make",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0,
        correction: text.slice(14, 447)
      },
      {
        value: "paint wall £300",
        start: 449
      }
    ],
    corrections: [
      {
        value: "Fit door £200",
        start: 0,
        correction: text.slice(14, 447)
      }
    ],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 440),
        start: 0
      },
      {
        value: "paint wall £300",
        start: 442
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door approx.",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 459),
        start: 0,
        correction: text.slice(0, 459)
      },
      {
        value: "Paint wall £300",
        start: 461
      }
    ],
    corrections: [
      {
        value: text.slice(0, 459),
        start: 0,
        correction: text.slice(0, 459)
      }
    ],
    notes: [],
    title: {
      value: "Fit door £200, actually. Kitchen",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200",
        start: 0
      },
      {
        value: "paint wall £300",
        start: 433
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Remove door £200",
        start: 0
      },
      {
        value: "paint wall £300",
        start: 454
      }
    ],
    corrections: [],
    notes: [
      "Confirm timing: take                                                                                                                                                                                                                                                                                                                                                                                                                                    it away"
    ],
    title: {
      value: "Remove door £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 444),
        start: 0
      },
      {
        value: "paint wall £300",
        start: 446
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: text.slice(0, 200),
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door £200, in the kitchen",
        start: 0
      },
      {
        value: "paint wall £300",
        start: 449
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200, in the kitchen",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 474),
        start: 0
      },
      {
        value: "paint wall £300",
        start: 480
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: text.slice(0, 199),
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 427),
        start: 0
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door £200,",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 643),
        start: 0,
        correction: text.slice(0, 643)
      },
      {
        value: "paint wall £300",
        start: 645
      }
    ],
    corrections: [
      {
        value: text.slice(0, 643),
        start: 0,
        correction: text.slice(0, 643)
      }
    ],
    notes: [],
    title: {
      value: text.slice(0, 200),
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: "Fit door 🛠️ £200",
        start: 0
      },
      {
        value: text.slice(19, 444),
        start: 19
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: "Fit door 🛠️ £200",
      start: 0
    }
  }),
  (text: string) => ({
    chunks: [
      {
        value: text.slice(0, 469),
        start: 0
      }
    ],
    corrections: [],
    notes: [],
    title: {
      value: text.slice(0, 200),
      start: 0
    }
  })
];

describe("RT-FIX-14 exact whole-text recognition (bb3dd576 baseline)", () => {
  it("pins the explicit exception count and rejects duplicate or missing case IDs", () => {
    expect(exceptions).toHaveLength(10);
    expect(new Set(exceptions.map(exception => exception.id)).size).toBe(10);
    const caseIds = new Set(cases.flatMap(([id]) => ["draft", "capture", "reader"].map(reader => `${id}/${reader}`)));
    for (const exception of exceptions) expect(caseIds.has(exception.id), exception.id).toBe(true);
  });
  it.each(cases.map(([label, text], index) => ({ label, text, index })))("$label", ({ text, index }) => {
    expect(oldDraft(text)).toEqual(expectedDrafts[index]!(text));
    for (const [name, actual, original] of [
      ["draft", outcome(() => plainDraft(text)), outcome(() => oldDraft(text))],
      ["capture", outcome(() => parseCaptureFixture("s", text)), outcome(() => oldCapture("s", text))],
      ["reader", outcome(() => readSpokenJob("s", text)), outcome(() => oldReader("s", text))],
    ] as const) {
      const id = `${cases[index]![0]}/${name}`;
      expectHistoricalOutcome(actual, original, exceptionsById.get(id));
    }
  });
  it("replacement amount crosses former window keeps the complete capture output", () => {
    const text = cases[0]![1];
    expect(parseCaptureFixture("s", text)).toEqual({
      title: {
        value: text.slice(0, 200),
        provenance: {
          kind: "extracted",
          span: {
            sourceId: "s",
            sourceVersion: 1,
            start: 0,
            end: 200
          }
        }
      },
      lines: [
        {
          description: {
            value: text.slice(0, 437),
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 437
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Spoken correction; confirm the quantity"
            }
          },
          unit: {
            value: "item",
            provenance: {
              kind: "defaulted",
              note: "Draft work item; confirm before quoting"
            }
          },
          unitPricePence: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Rate not stated exactly; never invented"
            }
          }
        },
        {
          description: {
            value: "paint wall",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 439,
                end: 449
              }
            }
          },
          quantity: {
            value: "1",
            provenance: {
              kind: "defaulted",
              note: "One item per draft line; confirm before quoting"
            }
          },
          unit: {
            value: "item",
            provenance: {
              kind: "defaulted",
              note: "Draft work item; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 30000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 450,
                end: 454
              }
            }
          }
        }
      ],
      materials: [
        {
          description: {
            value: "Review materials required",
            provenance: {
              kind: "inferred",
              note: "Suggestion for human review only"
            }
          }
        }
      ],
      questions: [
        {
          question: {
            value: "Confirm disposal and waste allowance",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: "A spoken correction was made: “Fit door £200, actually materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour pro”. Check the item, room, quantity and price; is the work in or out?",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: "Confirm price: Fit door £200, actually materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials four hundred pounds",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        }
      ]
    });
  });
  it("total cue beyond former window keeps the complete capture output", () => {
    const text = cases[1]![1];
    expect(parseCaptureFixture("s", text)).toEqual({
      title: {
        value: "Fit door £200",
        provenance: {
          kind: "extracted",
          span: {
            sourceId: "s",
            sourceVersion: 1,
            start: 0,
            end: 13
          }
        }
      },
      lines: [
        {
          description: {
            value: "Fit door",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 8
              }
            }
          },
          quantity: {
            value: "1",
            provenance: {
              kind: "defaulted",
              note: "One item per draft line; confirm before quoting"
            }
          },
          unit: {
            value: "item",
            provenance: {
              kind: "defaulted",
              note: "Draft work item; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 20000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 9,
                end: 13
              }
            }
          }
        }
      ],
      materials: [
        {
          description: {
            value: "Review materials required",
            provenance: {
              kind: "inferred",
              note: "Suggestion for human review only"
            }
          }
        }
      ],
      questions: [
        {
          question: {
            value: "Confirm disposal and waste allowance",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: "You said “£1500 including materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access materials labour protection disposal and access ”. Add a price to each line, or put it on one line.",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        }
      ]
    });
  });
  it("context room prefix with long spacing keeps the complete context-reader output", () => {
    const text = cases[15]![1];
    expect(readSpokenJob("s", text)).toEqual({
      version: "job-understanding.v1",
      title: {
        value: "Work described in your words",
        provenance: {
          kind: "defaulted",
          note: "No job title was stated"
        }
      },
      areas: [
        {
          key: "whole-job",
          name: {
            value: "Whole job",
            provenance: {
              kind: "defaulted",
              note: "No room was named before this work"
            }
          },
          kind: "whole_job"
        },
        {
          key: "kitchen",
          name: {
            value: "Kitchen",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 22,
                end: 29
              }
            }
          },
          kind: "room"
        }
      ],
      lines: [
        {
          description: {
            value: "Fit door",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 8
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 20000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 9,
                end: 13
              }
            }
          },
          areaKey: "whole-job",
          trade: {
            value: "Carpentry",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “door”"
            }
          },
          priceBasis: "line"
        },
        {
          description: {
            value: "paint wall",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 449,
                end: 459
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 30000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 460,
                end: 464
              }
            }
          },
          areaKey: "kitchen",
          trade: {
            value: "Decorating",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “paint”"
            }
          },
          priceBasis: "line"
        }
      ],
      areaPrices: [],
      wholeJobPrice: null,
      questions: [],
      timeline: [
        {
          start: 449,
          name: "Kitchen"
        }
      ]
    });
  });
  it("context room fillers beyond window keeps the complete context-reader output", () => {
    const text = cases[16]![1];
    expect(readSpokenJob("s", text)).toEqual({
      version: "job-understanding.v1",
      title: {
        value: "Work described in your words",
        provenance: {
          kind: "defaulted",
          note: "No job title was stated"
        }
      },
      areas: [
        {
          key: "whole-job",
          name: {
            value: "Whole job",
            provenance: {
              kind: "defaulted",
              note: "No room was named before this work"
            }
          },
          kind: "whole_job"
        },
        {
          key: "kitchen",
          name: {
            value: "Kitchen",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 22,
                end: 29
              }
            }
          },
          kind: "room"
        }
      ],
      lines: [
        {
          description: {
            value: "Fit door",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 8
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 20000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 9,
                end: 13
              }
            }
          },
          areaKey: "whole-job",
          trade: {
            value: "Carpentry",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “door”"
            }
          },
          priceBasis: "line"
        },
        {
          description: {
            value: text.slice(15, 474),
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 15,
                end: 474
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Price not said exactly; never invented"
            }
          },
          areaKey: "kitchen",
          trade: {
            value: "Kitchen fitting",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “kitchen”"
            }
          },
          priceBasis: "none"
        },
        {
          description: {
            value: "paint wall",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 480,
                end: 490
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 30000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 491,
                end: 495
              }
            }
          },
          areaKey: "kitchen",
          trade: {
            value: "Decorating",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “paint”"
            }
          },
          priceBasis: "line"
        }
      ],
      areaPrices: [],
      wholeJobPrice: null,
      questions: [],
      timeline: [
        {
          start: 15,
          name: "Kitchen"
        }
      ]
    });
  });
});

// Complete outputs recorded from git-show bb3dd576 sources in a temporary compilation.
// Recognition is exact over the whole text; description/question display limits remain unchanged.
describe("RT-FIX-14 correction amount far past the cue (bb3dd576 baseline)", () => {
  it.each([
    { label: "585 characters, amount more than 400 characters after cue", repetitions: 30, length: 585, wallStart: 570, priceStart: 581, minimumDistance: 400 },
    { label: "1,125 characters, amount more than 1,000 characters after cue", repetitions: 60, length: 1125, wallStart: 1110, priceStart: 1121, minimumDistance: 1000 },
  ])("$label closes the correction before the wall in both readers", ({ repetitions, length, wallStart, priceStart, minimumDistance }) => {
    const text = 'Fit door £200, actually ' + 'the door includes '.repeat(repetitions) + '£250, paint wall £300';
    expect(text).toHaveLength(length);
    expect(text.indexOf('£250') - text.indexOf('actually')).toBeGreaterThan(minimumDistance);
    expect(parseCaptureFixture("s", text)).toEqual({
      title: {
        value: text.slice(0, 200),
        provenance: {
          kind: "extracted",
          span: {
            sourceId: "s",
            sourceVersion: 1,
            start: 0,
            end: 200
          }
        }
      },
      lines: [
        {
          description: {
            value: text.slice(0, 500),
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 500
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Spoken correction; confirm the quantity"
            }
          },
          unit: {
            value: "item",
            provenance: {
              kind: "defaulted",
              note: "Draft work item; confirm before quoting"
            }
          },
          unitPricePence: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Rate not stated exactly; never invented"
            }
          }
        },
        {
          description: {
            value: "paint wall",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: wallStart,
                end: wallStart + 10
              }
            }
          },
          quantity: {
            value: "1",
            provenance: {
              kind: "defaulted",
              note: "One item per draft line; confirm before quoting"
            }
          },
          unit: {
            value: "item",
            provenance: {
              kind: "defaulted",
              note: "Draft work item; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 30000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: priceStart,
                end: length
              }
            }
          }
        }
      ],
      materials: [
        {
          description: {
            value: "Review materials required",
            provenance: {
              kind: "inferred",
              note: "Suggestion for human review only"
            }
          }
        }
      ],
      questions: [
        {
          question: {
            value: "Confirm disposal and waste allowance",
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: `A spoken correction was made: “${text.slice(0, 380)}”. Check the item, room, quantity and price; is the work in or out?`,
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: `Confirm price: ${text.slice(0, 450)}`,
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        },
        {
          question: {
            value: `Confirm the description for ${text.slice(0, 160)}; it is longer than one description and was shortened`,
            provenance: {
              kind: "inferred",
              note: "A human must resolve the source ambiguity"
            }
          }
        }
      ]
    });
    expect(readSpokenJob("s", text)).toEqual({
      version: "job-understanding.v1",
      title: {
        value: "Work described in your words",
        provenance: {
          kind: "defaulted",
          note: "No job title was stated"
        }
      },
      areas: [
        {
          key: "whole-job",
          name: {
            value: "Whole job",
            provenance: {
              kind: "defaulted",
              note: "No room was named before this work"
            }
          },
          kind: "whole_job"
        }
      ],
      lines: [
        {
          description: {
            value: text.slice(0, 500),
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: 0,
                end: 500
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Corrected when said; never resolved"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Corrected when said; never resolved"
            }
          },
          areaKey: "whole-job",
          trade: {
            value: "Carpentry",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “door”"
            }
          },
          priceBasis: "none"
        },
        {
          description: {
            value: "paint wall",
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: wallStart,
                end: wallStart + 10
              }
            }
          },
          quantity: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unit: {
            value: null,
            provenance: {
              kind: "defaulted",
              note: "Not said; confirm before quoting"
            }
          },
          unitPricePence: {
            value: 30000,
            provenance: {
              kind: "extracted",
              span: {
                sourceId: "s",
                sourceVersion: 1,
                start: priceStart,
                end: length
              }
            }
          },
          areaKey: "whole-job",
          trade: {
            value: "Decorating",
            provenance: {
              kind: "inferred",
              note: "Trade from the word “paint”"
            }
          },
          priceBasis: "line"
        }
      ],
      areaPrices: [],
      wholeJobPrice: null,
      questions: [
        {
          text: `Confirm price: ${text.slice(0, 450)}`,
          lineIndex: 0
        },
        {
          text: `A spoken correction was made: “${text.slice(0, 380)}”. Check the item, room, quantity and price; is the work in or out?`,
          lineIndex: 0
        }
      ],
      timeline: []
    });
  });
});
