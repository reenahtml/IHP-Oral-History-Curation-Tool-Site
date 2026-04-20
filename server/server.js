require("dotenv").config();
const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Serve static frontend files
app.use(express.static(path.join(__dirname, "..", "public")));

const upload = multer({ storage: multer.memoryStorage() });

/* ----------------------- Helpers ----------------------- */

function normalizeSpaces(s) {
  return s.replace(/\s+/g, " ").trim();
}

function isTimestampLine(line) {
  // "00:00:01,000 --> 00:00:03,000"
  return line.includes("-->") && line.includes(":") && line.includes(",");
}

function isNumericLine(line) {
  return /^\d+$/.test(line.trim());
}

function splitBlocks(srt) {
  // Normalize CRLF -> LF, then split by blank lines
  return srt
    .replace(/\r/g, "")
    .split("\n\n")
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((b) => b.length);
}

function lastName(fullName) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : fullName.trim();
}

/* -------------------- Speaker matching -------------------- */
/**
 * We support matching either:
 * - full name (user input)
 * - last name (derived from user input)
 *
 * And we allow cues like:
 * - "Amin: ..."
 * - "- Amin: ..."
 * - "— Amin: ..."
 */
function buildSpeakerMatchers(interviewerFull, intervieweeFull) {
  const interviewerLast = lastName(interviewerFull);
  const intervieweeLast = lastName(intervieweeFull);

  // Map lower-case label -> canonical FULL name
  const map = new Map();

  // interviewer
  map.set(interviewerFull.toLowerCase(), interviewerFull);
  map.set(interviewerLast.toLowerCase(), interviewerFull);

  // interviewee
  map.set(intervieweeFull.toLowerCase(), intervieweeFull);
  map.set(intervieweeLast.toLowerCase(), intervieweeFull);

  return { map, interviewerLast, intervieweeLast };
}

/* ---------------- SRT -> Utterances ----------------
   Returns [{speaker: FULL_NAME or "Unknown", text}]
   - timestamps removed
   - merges consecutive turns by same speaker
   - splits cues that contain multiple "Name:" turns inside the same cue
----------------------------------------------------- */

function cueTextFromBlock(block) {
  let i = 0;
  if (block[i] && isNumericLine(block[i])) i++;
  if (block[i] && isTimestampLine(block[i])) i++;
  const text = normalizeSpaces(block.slice(i).join(" "));
  return text;
}

/**
 * Split a cue into turns when it contains multiple speaker labels.
 * Example:
 *  "Amin: Hello. Henderson: Hi. Amin: Next..."
 * -> [
 *    {label:"Amin", content:"Hello."},
 *    {label:"Henderson", content:"Hi."},
 *    {label:"Amin", content:"Next..."}
 * ]
 */
function splitCueIntoTurns(cue) {
  // Find all "Name:" patterns in the cue
  // Match: optional dash, then a name (letters/spaces), then colon
  const re = /[-–—]?\s*([A-Za-z][A-Za-z\s]{0,79}):/g;

  const matches = [];
  let m;
  while ((m = re.exec(cue)) !== null) {
    // Only accept if at start of string or preceded by sentence-ending punctuation/space
    const before = cue.slice(0, m.index);
    const lastChar = before.slice(-1);
    if (m.index === 0 || /[\s.!?]/.test(lastChar)) {
      matches.push({ index: m.index, label: m[1].trim(), matchEnd: m.index + m[0].length });
    }
  }

  // No labels at all -> one raw chunk (handled as continuation)
  if (matches.length === 0) return [{ label: null, content: cue }];

  const turns = [];

  for (let k = 0; k < matches.length; k++) {
    const label = matches[k].label;
    const contentStart = matches[k].matchEnd;
    const contentEnd = (k + 1 < matches.length) ? matches[k + 1].index : cue.length;

    const rawContent = cue.slice(contentStart, contentEnd);
    const content = normalizeSpaces(rawContent);

    turns.push({ label, content });
  }

  // Remove any empty content turns
  return turns.filter(t => t.content && t.content.length > 0);
}

function parseSrtNoTimestamps(srtText, interviewerFull, intervieweeFull) {
  const { map: speakerMap } = buildSpeakerMatchers(interviewerFull, intervieweeFull);

  const blocks = splitBlocks(srtText);
  const utterances = [];
  let lastSpeaker = "";

  for (const block of blocks) {
    const cue = cueTextFromBlock(block);
    if (!cue) continue;

    const turns = splitCueIntoTurns(cue);

    for (const t of turns) {
      let speaker = "";
      let content = t.content;

      if (t.label) {
        const labelKey = t.label.toLowerCase();
        speaker = speakerMap.get(labelKey) || ""; // canonical FULL name if recognized
      }

      if (!speaker) speaker = lastSpeaker || "Unknown";
      content = normalizeSpaces(content);

      // Merge consecutive same speaker
      if (utterances.length && utterances[utterances.length - 1].speaker === speaker) {
        utterances[utterances.length - 1].text = normalizeSpaces(
          utterances[utterances.length - 1].text + " " + content
        );
      } else {
        utterances.push({ speaker, text: content });
      }

      lastSpeaker = speaker;
    }
  }

  return utterances;
}

/* ---------------- PDF-style formatting ----------------
   - First time a speaker appears: FULL name + colon
   - Subsequent: LAST name + colon
   - Blank line between speaker turns
------------------------------------------------------- */

function formatPdfStyle(utterances, interviewerFull, intervieweeFull) {
  const seen = new Set();
  const interviewerLast = lastName(interviewerFull);
  const intervieweeLast = lastName(intervieweeFull);

  return utterances
    .map((u) => {
      let label = u.speaker;

      if (!seen.has(u.speaker)) {
        seen.add(u.speaker);
        label = u.speaker; // full first time
      } else {
        // last name thereafter
        if (u.speaker.toLowerCase() === interviewerFull.toLowerCase()) label = interviewerLast;
        else if (u.speaker.toLowerCase() === intervieweeFull.toLowerCase()) label = intervieweeLast;
        else label = lastName(u.speaker);
      }

      return `${label}: ${u.text}`;
    })
    .join("\n"); // new line between turns
}

/* ---------------- Segment analyzer (unchanged) ---------------- */

const STOP = new Set([
  "the","a","an","and","or","but","if","then","so","to","of","in","on","for","with","as","at",
  "by","from","that","this","these","those","it","its","is","are","was","were","be","been",
  "i","you","he","she","we","they","me","him","her","us","them","my","your","our","their",
  "not","no","yes","do","did","does","done","have","has","had","will","would","can","could",
  "should","may","might","just","really","very","about","into","over","after","before",
  "there","here","what","when","where","who","why","how"
]);

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function topKeywords(text, n = 15) {
  const freq = new Map();
  for (const w of tokenize(text)) {
    if (w.length < 3) continue;
    if (STOP.has(w)) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map((x) => x[0]);
}

function topSubjects(text, min = 3, max = 5) {
  const tokens = tokenize(text).filter((w) => w.length >= 3 && !STOP.has(w));
  const bigramFreq = new Map();

  for (let i = 0; i < tokens.length - 1; i++) {
    const bi = tokens[i] + " " + tokens[i + 1];
    bigramFreq.set(bi, (bigramFreq.get(bi) || 0) + 1);
  }

  const scored = [...bigramFreq.entries()].sort((a, b) => b[1] - a[1]);
  const out = [];

  for (const [bi, f] of scored) {
    if (f < 2 && out.length >= min) continue;
    out.push(bi);
    if (out.length >= max) break;
  }

  while (out.length < min) out.push("general discussion");
  return out.slice(0, max);
}

/* ---------------- Routes ---------------- */

app.post("/format", upload.single("srt"), (req, res) => {
  try {
    const interviewer = (req.body.interviewer || "").trim();
    const interviewee = (req.body.interviewee || "").trim();

    if (!req.file) return res.status(400).json({ error: "Missing .srt file." });
    if (!interviewer || !interviewee) {
      return res.status(400).json({ error: "Missing interviewer/interviewee names." });
    }

    const srtText = req.file.buffer.toString("utf8");
    const utterances = parseSrtNoTimestamps(srtText, interviewer, interviewee);
    const transcript = formatPdfStyle(utterances, interviewer, interviewee);

    const baseName = (req.file.originalname || "transcript").replace(/\.srt$/i, "");
    const outName = `${baseName}_formatted.txt`;

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${outName}"`);
    return res.status(200).send(transcript);
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

/* ------------ Enhanced Local Keyword/Subject Extraction ------------ */

// Extended stop words for oral history context
const EXTENDED_STOP = new Set([
  ...STOP,
  // Common conversational words
  "think", "know", "say", "said", "like", "well", "yeah", "okay", "oh",
  "got", "get", "went", "going", "came", "come", "thing", "things",
  "lot", "lots", "kind", "sort", "actually", "basically", "probably",
  "something", "anything", "everything", "nothing", "someone", "anyone",
  "everyone", "way", "ways", "time", "times", "year", "years", "day", "days",
  "people", "person", "man", "woman", "guy", "guys", "stuff", "right",
  "mean", "means", "meant", "tell", "told", "talk", "talking", "talked",
  "look", "looking", "looked", "see", "saw", "seen", "feel", "felt",
  "want", "wanted", "need", "needed", "let", "make", "made", "take", "took",
  "put", "use", "used", "try", "tried", "keep", "kept", "give", "gave",
  "back", "still", "even", "also", "always", "never", "often", "sometimes",
  // Contractions and informal words
  "that's", "thats", "it's", "its", "i'm", "im", "i've", "ive", "i'd", "id",
  "i'll", "ill", "you're", "youre", "you've", "youve", "you'd", "youd", "you'll", "youll",
  "we're", "were", "we've", "weve", "we'd", "wed", "we'll", "well",
  "they're", "theyre", "they've", "theyve", "they'd", "theyd", "they'll", "theyll",
  "he's", "hes", "she's", "shes", "it's", "its", "who's", "whos", "what's", "whats",
  "there's", "theres", "here's", "heres", "that'd", "thatd", "who'd", "whod",
  "would've", "wouldve", "could've", "couldve", "should've", "shouldve",
  "can't", "cant", "won't", "wont", "don't", "dont", "doesn't", "doesnt",
  "didn't", "didnt", "isn't", "isnt", "aren't", "arent", "wasn't", "wasnt",
  "weren't", "werent", "haven't", "havent", "hasn't", "hasnt", "hadn't", "hadnt",
  "wouldn't", "wouldnt", "couldn't", "couldnt", "shouldn't", "shouldnt",
  "let's", "lets", "gonna", "gotta", "wanna", "kinda", "sorta", "dunno",
  // More filler words
  "because", "beacause", "becuz", "cause", "cuz", "though", "although",
  "however", "therefore", "really", "very", "just", "only", "maybe",
  "perhaps", "almost", "already", "anyway", "besides", "certainly",
  "definitely", "especially", "exactly", "finally", "generally",
  "honestly", "indeed", "mainly", "mostly", "naturally", "obviously",
  "particularly", "pretty", "quite", "simply", "specifically",
  "suddenly", "surely", "totally", "truly", "usually", "whatever",
  "whenever", "wherever", "whether", "whichever", "whoever",
  // More common verbs and words without substance
  "being", "been", "having", "doing", "getting", "making", "taking",
  "coming", "leaving", "starting", "ending", "beginning", "living",
  "working", "trying", "calling", "asking", "thinking", "knowing",
  "saying", "telling", "hearing", "seeing", "feeling", "wanting",
  "needing", "seems", "seemed", "seems", "become", "became", "becomes",
  "happen", "happened", "happens", "happening", "able", "around",
  "away", "done", "down", "first", "last", "long", "much", "little",
  "next", "other", "same", "such", "through", "whole", "another",
  "both", "each", "every", "few", "many", "most", "own", "same",
  // Generic nouns - buildings, places, objects
  "building", "buildings", "room", "rooms", "house", "houses", "place", "places",
  "area", "areas", "part", "parts", "side", "sides", "end", "ends",
  "student", "students", "teacher", "teachers", "class", "classes", "classroom", "classrooms",
  "office", "offices", "floor", "floors", "door", "doors", "window", "windows",
  "table", "tables", "chair", "chairs", "desk", "desks", "book", "books",
  "paper", "papers", "page", "pages", "word", "words", "letter", "letters",
  "number", "numbers", "name", "names", "point", "points", "question", "questions",
  "answer", "answers", "idea", "ideas", "problem", "problems", "example", "examples",
  "reason", "reasons", "case", "cases", "fact", "facts", "result", "results",
  "group", "groups", "member", "members", "team", "teams", "friend", "friends",
  "family", "families", "parent", "parents", "child", "children", "kid", "kids",
  "mother", "father", "brother", "sister", "son", "daughter", "wife", "husband",
  "car", "cars", "road", "roads", "street", "streets", "city", "cities",
  "country", "countries", "world", "state", "states", "town", "towns",
  "hand", "hands", "head", "heads", "face", "faces", "eye", "eyes", "body", "bodies",
  "life", "lives", "death", "deaths", "work", "works", "job", "jobs",
  "money", "school", "schools", "college", "colleges", "university", "universities",
  "program", "programs", "project", "projects", "system", "systems",
  "company", "companies", "business", "businesses", "market", "markets",
  "government", "governments", "law", "laws", "court", "courts",
  "water", "food", "air", "fire", "earth", "land", "ground", "sky",
  "morning", "afternoon", "evening", "night", "week", "weeks", "month", "months",
  "hour", "hours", "minute", "minutes", "second", "seconds", "moment", "moments",
  "today", "tomorrow", "yesterday", "tonight", "sometime", "anytime",
  "everything", "everyone", "everywhere", "nothing", "nobody", "nowhere",
  "course", "courses", "degree", "degrees", "level", "levels", "experience", "experiences",
  // Common phrases and fragments
  "all kinds", "kinds", "kind of", "sort of", "lots of", "a lot", "type", "types"
]);

// Subject category patterns
const SUBJECT_PATTERNS = {
  "Family and Personal Life": ["family", "mother", "father", "parent", "child", "children", "brother", "sister", "wife", "husband", "marriage", "married", "home", "house", "grew up", "childhood", "born"],
  "Education": ["school", "college", "university", "student", "teacher", "professor", "class", "study", "studied", "degree", "graduate", "education", "learn", "learned"],
  "Career and Work": ["job", "work", "worked", "career", "company", "business", "office", "profession", "employed", "employer", "industry", "occupation"],
  "Military Service": ["military", "army", "navy", "air force", "marine", "war", "soldier", "veteran", "service", "served", "combat", "deployed", "draft"],
  "Immigration and Migration": ["immigrate", "immigrant", "migration", "moved", "country", "foreign", "citizen", "citizenship", "visa", "refugee"],
  "Civil Rights and Social Justice": ["rights", "civil", "discrimination", "segregation", "equality", "justice", "protest", "movement", "activist"],
  "Religion and Faith": ["church", "religion", "religious", "faith", "god", "prayer", "spiritual", "temple", "mosque", "synagogue", "christian", "muslim", "jewish"],
  "Cultural Heritage": ["culture", "tradition", "heritage", "customs", "language", "ethnic", "identity", "community"],
  "Health and Medicine": ["health", "hospital", "doctor", "medical", "illness", "disease", "treatment", "medicine"],
  "Politics and Government": ["government", "political", "president", "congress", "vote", "election", "policy", "law", "legislation"],
  "Economic Conditions": ["money", "economic", "poverty", "wealth", "income", "financial", "depression", "recession"],
  "Arts and Entertainment": ["music", "art", "artist", "movie", "film", "theater", "performance", "creative"],
  "Technology and Science": ["technology", "computer", "science", "scientific", "research", "invention", "discovery"],
  "Sports and Recreation": ["sport", "sports", "team", "game", "play", "athletic", "recreation"]
};

function extractNamedEntities(text) {
  const entities = [];

  // Capitalized words that might be names/places (2+ consecutive capitalized words)
  const namePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;
  let match;
  while ((match = namePattern.exec(text)) !== null) {
    const name = match[1];
    if (!EXTENDED_STOP.has(name.toLowerCase())) {
      entities.push(name);
    }
  }

  // Single capitalized words (potential proper nouns)
  const singleCapPattern = /\b([A-Z][a-z]{2,})\b/g;
  while ((match = singleCapPattern.exec(text)) !== null) {
    const word = match[1];
    if (!EXTENDED_STOP.has(word.toLowerCase()) && !entities.includes(word)) {
      entities.push(word);
    }
  }

  // Years (1800-2099)
  const yearPattern = /\b(1[89]\d{2}|20[0-9]{2})\b/g;
  while ((match = yearPattern.exec(text)) !== null) {
    entities.push(match[1]);
  }

  // Decades
  const decadePattern = /\b((?:19|20)\d{2}s|(?:the\s+)?(?:twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties))\b/gi;
  while ((match = decadePattern.exec(text)) !== null) {
    entities.push(match[1]);
  }

  return entities;
}

function extractPhrases(text) {
  const words = text.toLowerCase().replace(/[^a-z0-9'\s-]/g, " ").split(/\s+/).filter(Boolean);
  const phrases = [];

  // Bigrams
  for (let i = 0; i < words.length - 1; i++) {
    const w1 = words[i], w2 = words[i + 1];
    if (w1.length >= 3 && w2.length >= 3 && !EXTENDED_STOP.has(w1) && !EXTENDED_STOP.has(w2)) {
      phrases.push(w1 + " " + w2);
    }
  }

  // Trigrams
  for (let i = 0; i < words.length - 2; i++) {
    const w1 = words[i], w2 = words[i + 1], w3 = words[i + 2];
    if (w1.length >= 3 && w3.length >= 3 && !EXTENDED_STOP.has(w1) && !EXTENDED_STOP.has(w3)) {
      phrases.push(w1 + " " + w2 + " " + w3);
    }
  }

  return phrases;
}

function scoreKeywords(text) {
  const words = text.toLowerCase().replace(/[^a-z0-9'\s-]/g, " ").split(/\s+/).filter(Boolean);
  const wordFreq = new Map();
  const totalWords = words.length;

  // Count word frequencies
  for (const w of words) {
    if (w.length >= 3 && !EXTENDED_STOP.has(w)) {
      wordFreq.set(w, (wordFreq.get(w) || 0) + 1);
    }
  }

  // Count phrase frequencies
  const phrases = extractPhrases(text);
  const phraseFreq = new Map();
  for (const p of phrases) {
    phraseFreq.set(p, (phraseFreq.get(p) || 0) + 1);
  }

  // Score words (frequency * inverse document frequency approximation)
  const scored = [];
  for (const [word, freq] of wordFreq) {
    // Boost longer words and less common ones
    const lengthBoost = Math.min(word.length / 5, 1.5);
    const score = freq * lengthBoost;
    scored.push({ term: word, score, type: "word" });
  }

  // Score phrases (higher weight for repeated phrases)
  for (const [phrase, freq] of phraseFreq) {
    if (freq >= 2) {
      scored.push({ term: phrase, score: freq * 2, type: "phrase" });
    }
  }

  // Add named entities with boost
  const entities = extractNamedEntities(text);
  const entityFreq = new Map();
  for (const e of entities) {
    entityFreq.set(e, (entityFreq.get(e) || 0) + 1);
  }
  for (const [entity, freq] of entityFreq) {
    scored.push({ term: entity, score: freq * 3, type: "entity" });
  }

  // Sort by score and deduplicate
  scored.sort((a, b) => b.score - a.score);

  const keywords = [];

  for (const item of scored) {
    if (keywords.length >= 15) break;

    const lower = item.term.toLowerCase();

    // Check if this term is part of an existing keyword or vice versa
    let shouldAdd = true;
    let indexToReplace = -1;

    for (let i = 0; i < keywords.length; i++) {
      const existingLower = keywords[i].toLowerCase();

      // If existing keyword contains this term, skip (existing is more specific)
      if (existingLower.includes(lower)) {
        shouldAdd = false;
        break;
      }

      // If this term contains an existing keyword, replace it (this is more specific)
      if (lower.includes(existingLower)) {
        indexToReplace = i;
        break;
      }
    }

    if (indexToReplace >= 0) {
      // Replace the less specific keyword with the more specific one
      keywords[indexToReplace] = item.term;
    } else if (shouldAdd) {
      keywords.push(item.term);
    }
  }

  // Capitalize first letter of each keyword
  return keywords.map(kw => {
    if (kw.length === 0) return kw;
    // If it's already capitalized (like a name or year), keep it
    if (kw[0] === kw[0].toUpperCase()) return kw;
    // Capitalize first letter
    return kw.charAt(0).toUpperCase() + kw.slice(1);
  });
}

function detectSubjects(text, keywords) {
  const textLower = text.toLowerCase();
  const keywordSet = new Set(keywords.map(k => k.toLowerCase()));
  const subjectScores = new Map();

  for (const [subject, patterns] of Object.entries(SUBJECT_PATTERNS)) {
    let score = 0;
    for (const pattern of patterns) {
      // Check if pattern appears in text
      if (textLower.includes(pattern)) {
        score += 2;
      }
      // Check if pattern matches any keyword
      for (const kw of keywordSet) {
        if (kw.includes(pattern) || pattern.includes(kw)) {
          score += 1;
        }
      }
    }
    if (score > 0) {
      subjectScores.set(subject, score);
    }
  }

  // Sort by score and return top 3-5
  const sorted = [...subjectScores.entries()].sort((a, b) => b[1] - a[1]);
  const subjects = sorted.slice(0, 5).map(([subj]) => subj);

  // If we don't have enough subjects, add generic ones
  if (subjects.length < 3) {
    if (!subjects.includes("Personal Narrative")) subjects.push("Personal Narrative");
    if (!subjects.includes("Oral History")) subjects.push("Oral History");
    if (!subjects.includes("Life Experience")) subjects.push("Life Experience");
  }

  return subjects.slice(0, 5);
}

app.post("/analyze", (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Missing text." });

    const keywords = scoreKeywords(text);
    const subjects = detectSubjects(text, keywords);

    res.json({ keywords, subjects });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

/* ------------ Location Finder ------------ */

// Common US states
const US_STATES = new Set([
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut",
  "Delaware", "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa",
  "Kansas", "Kentucky", "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan",
  "Minnesota", "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire",
  "New Jersey", "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio",
  "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota",
  "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "Washington", "West Virginia",
  "Wisconsin", "Wyoming", "District of Columbia"
]);

// Common countries
const COUNTRIES = new Set([
  "Afghanistan", "Albania", "Algeria", "Argentina", "Armenia", "Australia", "Austria",
  "Azerbaijan", "Bangladesh", "Belarus", "Belgium", "Bolivia", "Bosnia", "Brazil",
  "Bulgaria", "Cambodia", "Cameroon", "Canada", "Chile", "China", "Colombia", "Congo",
  "Costa Rica", "Croatia", "Cuba", "Czech Republic", "Denmark", "Dominican Republic",
  "Ecuador", "Egypt", "El Salvador", "England", "Estonia", "Ethiopia", "Finland", "France",
  "Germany", "Ghana", "Greece", "Guatemala", "Haiti", "Honduras", "Hungary", "Iceland",
  "India", "Indonesia", "Iran", "Iraq", "Ireland", "Israel", "Italy", "Jamaica", "Japan",
  "Jordan", "Kazakhstan", "Kenya", "Korea", "Kuwait", "Laos", "Latvia", "Lebanon", "Libya",
  "Lithuania", "Malaysia", "Mexico", "Morocco", "Myanmar", "Nepal", "Netherlands",
  "New Zealand", "Nicaragua", "Nigeria", "Norway", "Pakistan", "Palestine", "Panama",
  "Paraguay", "Peru", "Philippines", "Poland", "Portugal", "Puerto Rico", "Romania",
  "Russia", "Saudi Arabia", "Scotland", "Senegal", "Serbia", "Singapore", "Slovakia",
  "Slovenia", "Somalia", "South Africa", "Spain", "Sri Lanka", "Sudan", "Sweden",
  "Switzerland", "Syria", "Taiwan", "Tanzania", "Thailand", "Tunisia", "Turkey", "Uganda",
  "Ukraine", "United Arab Emirates", "United Kingdom", "United States", "Uruguay",
  "Uzbekistan", "Venezuela", "Vietnam", "Wales", "Yemen", "Zimbabwe"
]);

// University/college keywords
const UNIVERSITY_KEYWORDS = [
  "university", "college", "institute", "academy", "school of", "polytechnic"
];

// Major US cities
const MAJOR_CITIES = new Set([
  "New York", "Los Angeles", "Chicago", "Houston", "Phoenix", "Philadelphia", "San Antonio",
  "San Diego", "Dallas", "San Jose", "Austin", "Jacksonville", "Fort Worth", "Columbus",
  "Charlotte", "San Francisco", "Indianapolis", "Seattle", "Denver", "Washington",
  "Boston", "El Paso", "Nashville", "Detroit", "Oklahoma City", "Portland", "Las Vegas",
  "Memphis", "Louisville", "Baltimore", "Milwaukee", "Albuquerque", "Tucson", "Fresno",
  "Mesa", "Sacramento", "Atlanta", "Kansas City", "Colorado Springs", "Miami", "Raleigh",
  "Omaha", "Long Beach", "Virginia Beach", "Oakland", "Minneapolis", "Tulsa", "Tampa",
  "Arlington", "New Orleans", "Wichita", "Cleveland", "Bakersfield", "Aurora", "Anaheim",
  "Honolulu", "Santa Ana", "Riverside", "Corpus Christi", "Lexington", "Henderson",
  "Stockton", "Saint Paul", "Cincinnati", "St. Louis", "Pittsburgh", "Greensboro",
  "Lincoln", "Anchorage", "Plano", "Orlando", "Irvine", "Newark", "Durham", "Chula Vista",
  "Toledo", "Fort Wayne", "St. Petersburg", "Laredo", "Jersey City", "Chandler", "Madison",
  "Lubbock", "Scottsdale", "Reno", "Buffalo", "Gilbert", "Glendale", "North Las Vegas",
  "Winston-Salem", "Chesapeake", "Norfolk", "Fremont", "Garland", "Irving", "Hialeah",
  "Richmond", "Boise", "Spokane", "Baton Rouge", "Tacoma", "San Bernardino", "Modesto",
  "Fontana", "Des Moines", "Moreno Valley", "Santa Clarita", "Fayetteville", "Birmingham",
  "Oxnard", "Rochester", "Port St. Lucie", "Grand Rapids", "Huntsville", "Salt Lake City",
  "Frisco", "Yonkers", "Amarillo", "Glendale", "Huntington Beach", "McKinney", "Montgomery",
  "Augusta", "Aurora", "Akron", "Little Rock", "Tempe", "Columbus", "Overland Park",
  "Grand Prairie", "Tallahassee", "Cape Coral", "Mobile", "Knoxville", "Shreveport",
  "Worcester", "Ontario", "Vancouver", "Sioux Falls", "Chattanooga", "Brownsville",
  "Fort Lauderdale", "Providence", "Newport News", "Rancho Cucamonga", "Santa Rosa",
  "Peoria", "Oceanside", "Elk Grove", "Salem", "Pembroke Pines", "Eugene", "Garden Grove",
  "Cary", "Fort Collins", "Corona", "Springfield", "Jackson", "Alexandria", "Hayward",
  "Lancaster", "Salinas", "Palmdale", "Hollywood", "Pasadena", "Sunnyvale", "Macon",
  "Pomona", "Escondido", "Killeen", "Naperville", "Joliet", "Bellevue", "Rockford",
  "Savannah", "Paterson", "Bridgeport", "Torrance", "McAllen", "Syracuse", "Midland",
  "Pasadena", "Murfreesboro", "Miramar", "Dayton", "Fullerton", "Olathe", "Orange",
  "Thornton", "Roseville", "Denton", "Waco", "Surprise", "Carrollton", "West Valley City",
  "Charleston", "Warren", "Hampton", "Gainesville", "Visalia", "Coral Springs", "Columbia",
  "Cedar Rapids", "Sterling Heights", "New Haven", "Stamford", "Concord", "Kent",
  "Santa Clara", "Elizabeth", "Round Rock", "Thousand Oaks", "Lafayette", "Athens",
  "Topeka", "Simi Valley", "Fargo", "Norman", "Abilene", "Wilmington", "Hartford",
  "Victorville", "Pearland", "Vallejo", "Ann Arbor", "Berkeley", "Allentown", "Richardson",
  "Odessa", "Arvada", "Cambridge", "Sugar Land", "Beaumont", "Lansing", "Evansville",
  "Rochester", "Independence", "Fairfield", "Provo", "Clearwater", "College Station",
  "West Jordan", "Carlsbad", "El Monte", "Murrieta", "Temecula", "Springfield", "Palm Bay",
  "Costa Mesa", "Westminster", "North Charleston", "Miami Gardens", "Manchester",
  "High Point", "Downey", "Clovis", "Pompano Beach", "Pueblo", "Elgin", "Lowell",
  "Antioch", "West Palm Beach", "Peoria", "Everett", "Ventura", "Centennial", "Lakeland",
  "Gresham", "Richmond", "Billings", "Inglewood", "Broken Arrow", "Sandy Springs",
  "Jurupa Valley", "Hillsboro", "Waterbury", "Santa Maria", "Boulder", "Greeley",
  "Daly City", "Meridian", "Lewisville", "Davie", "West Covina", "League City", "Tyler",
  "Norwalk", "San Mateo", "Green Bay", "Wichita Falls", "Sparks", "Lakewood", "Burbank"
]);

// World cities (major international cities)
const WORLD_CITIES = new Set([
  "London", "Paris", "Tokyo", "Beijing", "Shanghai", "Mumbai", "Delhi", "Kolkata",
  "Chennai", "Bangalore", "Hyderabad", "Cairo", "Lagos", "Johannesburg", "Cape Town",
  "Sydney", "Melbourne", "Brisbane", "Perth", "Auckland", "Toronto", "Montreal",
  "Vancouver", "Mexico City", "Guadalajara", "Monterrey", "Sao Paulo", "Rio de Janeiro",
  "Buenos Aires", "Lima", "Bogota", "Santiago", "Caracas", "Madrid", "Barcelona",
  "Rome", "Milan", "Naples", "Venice", "Florence", "Berlin", "Munich", "Hamburg",
  "Frankfurt", "Vienna", "Zurich", "Geneva", "Amsterdam", "Brussels", "Stockholm",
  "Oslo", "Copenhagen", "Helsinki", "Dublin", "Edinburgh", "Manchester", "Birmingham",
  "Liverpool", "Glasgow", "Athens", "Istanbul", "Moscow", "St. Petersburg", "Kiev",
  "Warsaw", "Prague", "Budapest", "Bucharest", "Sofia", "Belgrade", "Zagreb", "Sarajevo",
  "Lisbon", "Porto", "Tel Aviv", "Jerusalem", "Dubai", "Abu Dhabi", "Riyadh", "Jeddah",
  "Kuwait City", "Doha", "Manama", "Muscat", "Amman", "Beirut", "Damascus", "Baghdad",
  "Tehran", "Kabul", "Islamabad", "Karachi", "Lahore", "Dhaka", "Kathmandu", "Colombo",
  "Bangkok", "Ho Chi Minh City", "Hanoi", "Singapore", "Kuala Lumpur", "Jakarta",
  "Manila", "Hong Kong", "Taipei", "Seoul", "Busan", "Osaka", "Kyoto", "Nagoya"
]);

function extractLocations(text, excludeNames = []) {
  // Normalize text - replace line breaks with spaces to capture multi-line names
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ');

  // Build a set of names to exclude (full names and individual parts)
  const namesToExclude = new Set();
  for (const name of excludeNames) {
    if (!name) continue;
    // Add full name
    namesToExclude.add(name.toLowerCase());
    // Add each part of the name (first, last, etc.)
    for (const part of name.split(/\s+/)) {
      if (part.length > 2) {
        namesToExclude.add(part.toLowerCase());
      }
    }
  }

  const universities = new Set();
  const cities = new Set();
  const states = new Set();
  const countries = new Set();
  const other = new Set();

  // Extract university names (patterns like "X University", "University of X", "X College")
  // Must have proper capitalization - University/College/etc must be capitalized
  const uniPatterns = [
    // "X University in Y" or "X University of Y" patterns - requires capital U
    /\b(?:[Tt]he\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+(?:University|College|Institute|Academy)(?:\s+(?:in|of|at)\s+[A-Z][a-z]+)?)\b/g,
    // "University of X" pattern
    /\b(?:[Tt]he\s+)?(University\s+of\s+[A-Z][a-z]+(?:[\s-]+[A-Z][a-z]+)*)\b/g,
    // "X State University" pattern
    /\b(?:[Tt]he\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+State\s+University)\b/g,
    // Acronyms like UCLA, MIT, etc.
    /\b([A-Z]{2,5})\b/g
  ];

  // Words that shouldn't be the entire university name
  const invalidNames = new Set(["the", "a", "an", "this", "that", "my", "our", "their", "his", "her", "its", "and", "to", "in", "of", "at"]);

  for (const pattern of uniPatterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      let name = match[1].trim();

      // Skip if the name is just a stop word
      if (invalidNames.has(name.toLowerCase())) {
        continue;
      }

      // Skip incomplete names like "The University" or just "University"
      if (/^(the\s+)?university$/i.test(name) || /^(the\s+)?college$/i.test(name)) {
        continue;
      }

      // Skip if too short (less than 5 chars and not an acronym)
      if (name.length < 5 && !/^[A-Z]{2,5}$/.test(name)) {
        continue;
      }

      // Check if it's likely a university acronym (2-5 uppercase letters)
      if (/^[A-Z]{2,5}$/.test(name)) {
        // Only add if it looks like a known university acronym pattern
        const commonUniAcronyms = ["MIT", "UCLA", "USC", "NYU", "LSU", "OSU", "PSU", "ASU", "FSU", "MSU", "UNC", "UVA", "UGA", "UF", "UT", "CU", "BU", "GW", "CMU", "UCSD", "UCSB", "UCI", "UCR", "UNLV", "UTEP", "UTSA", "SDSU", "SJSU", "CSUN", "WSU", "KU", "KSU"];
        if (commonUniAcronyms.includes(name)) {
          universities.add(name);
        }
      } else if (UNIVERSITY_KEYWORDS.some(kw => name.toLowerCase().includes(kw))) {
        universities.add(name);
      }
    }
  }

  // Check for US states
  for (const state of US_STATES) {
    const stateRegex = new RegExp(`\\b${state}\\b`, "gi");
    if (stateRegex.test(text)) {
      states.add(state);
    }
  }

  // Check for countries
  for (const country of COUNTRIES) {
    const countryRegex = new RegExp(`\\b${country}\\b`, "gi");
    if (countryRegex.test(text)) {
      countries.add(country);
    }
  }

  // Check for major US cities
  for (const city of MAJOR_CITIES) {
    // Skip if city name matches an excluded name
    if (namesToExclude.has(city.toLowerCase())) continue;
    const cityRegex = new RegExp(`\\b${city}\\b`, "gi");
    if (cityRegex.test(text)) {
      cities.add(city);
    }
  }

  // Check for world cities
  for (const city of WORLD_CITIES) {
    // Skip if city name matches an excluded name
    if (namesToExclude.has(city.toLowerCase())) continue;
    const cityRegex = new RegExp(`\\b${city}\\b`, "gi");
    if (cityRegex.test(text)) {
      cities.add(city);
    }
  }

  // Extract other potential location names (capitalized words followed by location indicators)
  const locationIndicators = [
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+(?:County|Township|Borough|Parish|District|Region|Province|Territory)\b/g,
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+(?:River|Lake|Mountain|Valley|Bay|Beach|Island|Peninsula|Desert|Forest|Park)\b/g,
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+(?:Street|Avenue|Boulevard|Road|Highway|Drive)\b/g
  ];

  for (const pattern of locationIndicators) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const fullMatch = match[0];
      if (!EXTENDED_STOP.has(match[1].toLowerCase())) {
        other.add(fullMatch);
      }
    }
  }

  // Deduplicate - prefer more specific terms
  const allLocations = [...universities, ...cities, ...states, ...countries, ...other];

  // Remove cities that are also state names (like Washington, Georgia)
  for (const state of states) {
    if (cities.has(state) && !text.toLowerCase().includes(`${state.toLowerCase()} city`)) {
      // Keep as state unless explicitly "X City"
    }
  }

  // Deduplicate universities - merge variations like "X-Y" and "X Y", but keep distinct institutions
  const uniArray = [...universities];
  const filteredUnis = [];

  // Normalize function for comparison (replace hyphens with spaces, lowercase)
  const normalize = (s) => s.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();

  // Sort by length descending (longer names first)
  uniArray.sort((a, b) => b.length - a.length);

  for (const uni of uniArray) {
    const normalizedUni = normalize(uni);

    // Check if this is a duplicate of an existing one (same when normalized)
    const isDuplicate = filteredUnis.some(existing =>
      normalize(existing) === normalizedUni
    );

    if (!isDuplicate) {
      filteredUnis.push(uni);
    }
  }

  return {
    universities: filteredUnis.sort(),
    cities: [...cities].sort(),
    states: [...states].sort(),
    countries: [...countries].sort(),
    other: [...other].sort()
  };
}

app.post("/locations", (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    const excludeNames = req.body.excludeNames || [];
    if (!text) return res.status(400).json({ error: "Missing text." });

    const locations = extractLocations(text, excludeNames);
    res.json(locations);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

/* -------------------- Retired Faculty Identifier -------------------- */

const RETIRED_FACULTY = [
  "Peter Amann",
  "Hoyt Anderson",
  "Eugene Arden",
  "Alan Baum",
  "Ron Blackburn",
  "Bill Campbell",
  "Paul Carter",
  "Carl Cohen",
  "Howard Conlon",
  "Richard Czarnecki",
  "Dennis Diebolt",
  "David Emerson",
  "Allan Emery",
  "James Evanoff",
  "Robben Fleming",
  "Cedric Fricke",
  "Leonard Goodall",
  "Pat Goodall",
  "Helen Graves",
  "Eugene Grewe",
  "Donald Haidys",
  "Gary Heitman",
  "Emanuel Hertzler",
  "Geral Houle",
  "William Jenkins",
  "Bernard Klein",
  "Richard Krachenburg",
  "Robert Lyjak",
  "William Martin",
  "Murray Miller",
  "Dennis Papazian",
  "Archie Pearson",
  "Donald Proctor",
  "Richard Roehl",
  "Rosalyn Saltz",
  "Arthur Saltzman",
  "Joyce Zimoski",
  "Robert Simpson",
  "Robert Smock",
  "William Stirton",
  "Vic Streeter",
  "Courtney Thomas",
  "Paul Trojan",
  "Edward Sayles",
  "Sidney Warschausky",
  "Blenda Wilson",
  "Elnora Ford",
  "Grace Kachaturoff",
  "Harlan Hatcher",
  "George Kuajian",
  "Marilyn Rosenthal",
  "Virginia Sayles"
];

// Build a map of last names to full names for quick lookup
const FACULTY_BY_LAST_NAME = new Map();
for (const name of RETIRED_FACULTY) {
  const parts = name.split(/\s+/);
  const lastName = parts[parts.length - 1];
  if (!FACULTY_BY_LAST_NAME.has(lastName)) {
    FACULTY_BY_LAST_NAME.set(lastName, []);
  }
  FACULTY_BY_LAST_NAME.get(lastName).push(name);
}

function parseSrtTimestamp(timestampLine) {
  // "00:00:01,000 --> 00:00:03,000" -> extract start time
  const match = timestampLine.match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
  if (!match) return null;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);
  // Format as HH:MM:SS or MM:SS if hours is 0
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function findFacultyInSrt(srtContent) {
  const results = new Map(); // faculty name -> array of timestamps

  const blocks = splitBlocks(srtContent);

  for (const block of blocks) {
    let timestamp = null;
    let textLines = [];

    for (const line of block) {
      if (isNumericLine(line)) continue;
      if (isTimestampLine(line)) {
        timestamp = parseSrtTimestamp(line);
      } else {
        textLines.push(line);
      }
    }

    const text = textLines.join(' ');

    // Check for full names first
    for (const fullName of RETIRED_FACULTY) {
      const regex = new RegExp(`\\b${fullName.replace(/\s+/g, '\\s+')}\\b`, 'i');
      if (regex.test(text)) {
        if (!results.has(fullName)) {
          results.set(fullName, []);
        }
        if (timestamp && !results.get(fullName).includes(timestamp)) {
          results.get(fullName).push(timestamp);
        }
      }
    }

    // Check for last names — but only when used as a person reference,
    // not as part of a company/brand/place name.
    // Skip if the last name already matched as part of a full name above.
    for (const [lastName, fullNames] of FACULTY_BY_LAST_NAME) {
      // Skip if every faculty member with this last name was already matched by full name in this block
      const allAlreadyMatched = fullNames.every((fn) => {
        const fullRegex = new RegExp(`\\b${fn.replace(/\s+/g, '\\s+')}\\b`, 'i');
        return fullRegex.test(text);
      });
      if (allAlreadyMatched) continue;

      const regex = new RegExp(`\\b${lastName}\\b`, 'ig');
      let match;
      while ((match = regex.exec(text)) !== null) {
        // Look at the words immediately before and after the match
        const beforeRaw = text.slice(Math.max(0, match.index - 40), match.index);
        const afterRaw = text.slice(match.index + lastName.length, match.index + lastName.length + 40);
        const before = beforeRaw.toLowerCase();
        const after = afterRaw.toLowerCase();

        // Skip if surrounded by non-person context (companies, brands, places,
        // employment references like "job with/at Ford", etc.)
        const nonPersonContext = /\b(motor|motors|company|companies|corp|corporation|inc|plant|plants|factory|factories|foundation|building|buildings|hall|field|road|street|avenue|boulevard|drive|highway|bridge|park|airport|hospital|museum|library|theater|theatre|center|lake|river|brand|model|car|cars|vehicle|truck|hotel|tower|plaza|estate|job|jobs|work|worked|working|hire|hired|employ|employed|engineer|engineered|assembly|line|shift|union|wage|wages|salary|retire|retired|pension)\b/;
        const employerPattern = /\b(at|with|for|from|join|joined|joining|left|leaving)\s*$/;
        if (nonPersonContext.test(before) || nonPersonContext.test(after)) continue;
        if (employerPattern.test(before)) continue;

        // Also skip if preceded by a first name that doesn't match any faculty first name
        // (e.g., "Henry Ford" — Henry is not the first name of any Ford in our list)
        const precedingNameMatch = beforeRaw.match(/\b([A-Za-z]+)\s*$/);
        if (precedingNameMatch) {
          const precedingWord = precedingNameMatch[1];
          const isKnownFirstName = fullNames.some((fn) => {
            const firstName = fn.split(/\s+/)[0];
            return firstName.toLowerCase() === precedingWord.toLowerCase();
          });
          const looksLikeFirstName = /^[A-Z][a-z]{2,}$/.test(precedingWord);
          // If preceded by a capitalized name that ISN'T the faculty member's first name, skip
          if (looksLikeFirstName && !isKnownFirstName) continue;
        }

        // Valid person reference — add all faculty with this last name
        for (const fullName of fullNames) {
          if (!results.has(fullName)) {
            results.set(fullName, []);
          }
          if (timestamp && !results.get(fullName).includes(timestamp)) {
            results.get(fullName).push(timestamp);
          }
        }
        break; // one valid match per block is enough
      }
    }
  }

  // Convert to sorted array
  const output = [];
  for (const [name, timestamps] of results) {
    output.push({
      name,
      timestamps: timestamps.sort()
    });
  }

  // Sort by name
  output.sort((a, b) => a.name.localeCompare(b.name));

  return output;
}

app.post("/faculty", upload.single("file"), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const srtContent = req.file.buffer.toString("utf-8");
    const faculty = findFacultyInSrt(srtContent);

    res.json({ faculty });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

/* -------------------- Subject Term Matcher -------------------- */

const fs = require("fs");
const THESAURUS_TERMS = JSON.parse(
  fs.readFileSync(path.join(__dirname, "thesaurus.json"), "utf-8")
);

// Words too generic to be meaningful signals on their own.
// These appear in nearly every thesaurus term or in common speech
// and cause false matches when used as the sole overlap.
const GENERIC_WORDS = new Set([
  // Structural facet words
  "united", "states", "history", "century", "20th", "21st", "19th",
  "anecdotes", "attitudes", "etc", "aspects", "conditions", "life",
  "customs", "law", "legislation", "evaluation",
  "interviews", "biography", "prevention", "services", "social",
  "moral", "ethical", "psychological", "sociological", "economic",
  "management", "cross-cultural", "studies", "marketing", "public",
  "congresses",
  // Words that appear in most thesaurus terms but carry no topical signal
  "college", "colleges", "university", "universities", "students",
  "student", "teachers", "teacher", "education", "higher",
  "american", "women", "united", "states", "men", "people",
  "administrators", "members", "affairs", "work", "staff",
  "faculty", "department", "professional", "training",
  "employment", "selection", "appointment", "relationships",
  "activity", "political", "religious", "mental", "health",
  "promotion", "promotions", "rating", "recruiting",
  "counseling", "financial", "information", "cooperation",
  // Common English words that slip through as facet tokens
  "and", "for", "with", "the", "from", "into", "about", "over",
  "after", "before", "between", "under", "their", "them", "other",
  "also", "been", "being", "have", "has", "had", "that", "this",
  "these", "those", "which", "what", "when", "where", "who", "how",
  "not", "all", "each", "every", "both", "few", "more", "most",
  "some", "such", "than", "too", "very", "can", "will", "just",
  "don", "should", "now", "use", "her", "his", "its", "our",
  "center", "against", "part", "time",
  // Geographic terms that are context not subject
  "michigan", "dearborn", "ann", "arbor", "region", "north"
]);

// Build an index: for each term, extract the distinguishing concept tokens.
// We separate "distinguishing" words (topical signal) from "generic" words
// (appear in most terms). A match is only meaningful when the distinguishing
// words overlap with the input text.
const thesaurusIndex = THESAURUS_TERMS.map((term) => {
  const facets = term.split("--").map((f) => f.trim());

  const distinguishing = new Set(); // topical signal words
  const generic = new Set();        // common filler words
  const conceptPhrases = [];        // full facet phrases for substring matching

  for (const facet of facets) {
    const cleaned = facet.replace(/["\u201C\u201D]/g, "").trim();
    const lc = cleaned.toLowerCase();

    // Skip pure geographic/temporal facets
    if (lc === "united states" || lc === "michigan" || lc === "ann arbor" ||
        /^\d{2}(st|nd|rd|th)\s+century$/.test(lc) || lc === "anecdotes" ||
        lc === "attitudes") continue;

    conceptPhrases.push(lc);

    const words = lc.replace(/[^a-z0-9'\s-]/g, " ").split(/\s+/).filter(Boolean);
    for (const w of words) {
      if (w.length < 3) continue;
      if (GENERIC_WORDS.has(w)) {
        generic.add(w);
      } else {
        distinguishing.add(w);
      }
    }
  }

  return {
    term,
    distinguishing: [...distinguishing],
    generic: [...generic],
    conceptPhrases
  };
});

// Simple stemmer: strip common suffixes to allow "newspapers" to match "newspaper", etc.
function stem(word) {
  return word
    .replace(/ies$/, "y")
    .replace(/ves$/, "f")
    .replace(/(s|ed|ing|ment|tion|ness|ity|ous|ive|able|ible|ful|less|ly)$/, "")
    .replace(/(.)\1$/, "$1"); // collapsed double letters from suffix removal
}

function matchSubjects(text, maxResults = 20) {
  const textLower = text.toLowerCase();
  const textTokens = textLower
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  const textTokenSet = new Set(textTokens);

  // Also build a stemmed token set for fuzzy matching
  const textStemSet = new Set(textTokens.map(stem));

  // Build bigrams from text for phrase matching
  const textBigrams = new Set();
  for (let i = 0; i < textTokens.length - 1; i++) {
    textBigrams.add(textTokens[i] + " " + textTokens[i + 1]);
  }

  const scored = [];

  for (const entry of thesaurusIndex) {
    // Count how many DISTINGUISHING words from this term appear in the text.
    // Use both exact and stemmed matching.
    let distMatches = 0;
    for (const w of entry.distinguishing) {
      if (textTokenSet.has(w) || textStemSet.has(stem(w))) {
        distMatches++;
      }
    }

    // A term must have at least one distinguishing word match to be relevant.
    if (distMatches === 0) continue;

    // For terms with 2+ distinguishing words, require at least 2 matches.
    // This prevents single-word false positives.
    if (entry.distinguishing.length >= 2 && distMatches < 2) continue;

    let score = 0;

    // Coverage of distinguishing words (how much of the term's topic is present)
    const distCoverage = entry.distinguishing.length > 0
      ? distMatches / entry.distinguishing.length
      : 0;

    // Require meaningful coverage: at least 50% of distinguishing words must match
    if (distCoverage < 0.5) continue;

    score += distCoverage * 10;

    // Raw count of distinguishing matches (more = stronger signal)
    score += distMatches * 3;

    // Large bonus for multi-word phrase matches in the text (very strong signal).
    // The phrase must contain at least one distinguishing word.
    for (const phrase of entry.conceptPhrases) {
      if (phrase.length >= 8 && phrase.includes(" ") && textLower.includes(phrase)) {
        const phraseHasDistinguishing = entry.distinguishing.some((d) => phrase.includes(d));
        if (phraseHasDistinguishing) {
          score += 15;
        }
      }
    }

    // Bonus for bigram overlap between term phrases and text
    for (const phrase of entry.conceptPhrases) {
      const phraseWords = phrase.split(/\s+/).filter((w) => w.length >= 3);
      if (phraseWords.length >= 2) {
        for (let i = 0; i < phraseWords.length - 1; i++) {
          const bi = phraseWords[i] + " " + phraseWords[i + 1];
          const hasSignal = !GENERIC_WORDS.has(phraseWords[i]) || !GENERIC_WORDS.has(phraseWords[i + 1]);
          if (hasSignal && textBigrams.has(bi)) {
            score += 8;
          }
        }
      }
    }

    // Penalty for very specific sub-faceted terms (prefer broader matches)
    const facetCount = entry.term.split("--").length;
    if (facetCount > 3) score *= 0.85;
    if (facetCount > 4) score *= 0.85;

    scored.push({ term: entry.term, score });
  }

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  // Deduplicate: keep only the highest-scoring term per base heading
  const results = [];
  const seenBases = new Set();

  for (const item of scored) {
    if (results.length >= maxResults) break;

    const base = item.term.split("--")[0].trim().toLowerCase();
    if (seenBases.has(base)) continue;
    seenBases.add(base);

    results.push(item.term);
  }

  return results;
}

app.post("/subjects", (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Missing text." });

    const maxResults = parseInt(req.body.maxResults) || 20;
    const subjects = matchSubjects(text, maxResults);

    res.json({ subjects });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend running on port ${PORT}`));

