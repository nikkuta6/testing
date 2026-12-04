const DRAFT_KEY = 'ide_program_draft';

export function readStored(key) {
  try { return JSON.parse(globalThis.localStorage.getItem(key)); }
  catch { return null; }
}

export function writeStored(key, value) {
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

// Store the example and the user's program together so a reload can restore either.
export class EditorDraft {
  constructor(initialText) {
    const saved = readStored(DRAFT_KEY);
    this.text = typeof saved?.text === 'string' ? saved.text : initialText;
    this.program = typeof saved?.program === 'string' ? saved.program : null;
  }

  openExample(text) {
    this.program ??= this.text;
    this.text = text;
  }

  restoreProgram() {
    if (this.program === null) return;
    this.text = this.program;
    this.program = null;
  }

  save() {
    return writeStored(DRAFT_KEY, { text: this.text, program: this.program });
  }
}
