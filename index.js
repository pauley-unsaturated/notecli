#!/usr/bin/env node

const { execSync } = require('child_process');
const { program } = require('commander');
const readline = require('readline');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Exit codes
const EXIT_SUCCESS = 0;
const EXIT_ERROR = 1;
const EXIT_NOT_FOUND = 2;

// Helper to run AppleScript via temp file for reliability
function runAppleScript(script) {
  const tmpFile = path.join(os.tmpdir(), `notecli-${Date.now()}.scpt`);
  try {
    fs.writeFileSync(tmpFile, script);
    const result = execSync(`osascript "${tmpFile}"`, {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024
    });
    return result.trim();
  } catch (err) {
    if (err.stderr) {
      throw new Error(err.stderr.trim());
    }
    throw err;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

// Alias for backward compatibility
const runAppleScriptMulti = runAppleScript;

// Strip HTML tags from text
function stripHtml(html) {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Fuzzy search match
function fuzzyMatch(text, query) {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();

  // Direct substring match
  if (lowerText.includes(lowerQuery)) return true;

  // Fuzzy: all query chars appear in order
  let textIdx = 0;
  for (const char of lowerQuery) {
    const foundIdx = lowerText.indexOf(char, textIdx);
    if (foundIdx === -1) return false;
    textIdx = foundIdx + 1;
  }
  return true;
}

// Read from stdin if no body provided
async function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }

    let data = '';
    const rl = readline.createInterface({
      input: process.stdin,
      terminal: false
    });

    rl.on('line', (line) => {
      data += line + '\n';
    });

    rl.on('close', () => {
      resolve(data.trim());
    });
  });
}

// Escape text for AppleScript
function escapeForAppleScript(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

// Get all folders
function getFolders() {
  const script = `
tell application "Notes"
  set output to ""
  repeat with f in folders
    set output to output & (name of f) & linefeed
  end repeat
  return output
end tell`;

  const result = runAppleScriptMulti(script);
  if (!result) return [];
  return result.split('\n').filter(f => f.trim());
}

// Get all notes with metadata
function getNotes(folderName = null) {
  let script;

  if (folderName) {
    script = `
tell application "Notes"
  set output to ""
  repeat with f in folders
    if name of f is "${escapeForAppleScript(folderName)}" then
      repeat with n in notes of f
        try
          set noteId to id of n
          set noteTitle to name of n
          set noteFolder to name of f
          set noteMod to modification date of n
          set output to output & noteId & "|||" & noteTitle & "|||" & noteFolder & "|||" & (noteMod as string) & linefeed
        end try
      end repeat
    end if
  end repeat
  return output
end tell`;
  } else {
    script = `
tell application "Notes"
  set output to ""
  repeat with f in folders
    set folderName to name of f
    repeat with n in notes of f
      try
        set noteId to id of n
        set noteTitle to name of n
        set noteMod to modification date of n
        set output to output & noteId & "|||" & noteTitle & "|||" & folderName & "|||" & (noteMod as string) & linefeed
      end try
    end repeat
  end repeat
  return output
end tell`;
  }

  const result = runAppleScriptMulti(script);
  if (!result) return [];

  return result.split('\n').filter(line => line.trim()).map(entry => {
    const [id, title, folder, modified] = entry.split('|||');
    return { id, title, folder, modified };
  }).filter(n => n.id && n.title);
}

// Find note by title (case-insensitive)
function findNotesByTitle(title, folderName = null) {
  const notes = getNotes(folderName);
  const lowerTitle = title.toLowerCase();
  return notes.filter(n => n.title.toLowerCase() === lowerTitle);
}

// Get note body by ID
function getNoteBody(noteId) {
  const script = `
tell application "Notes"
  set theNote to note id "${escapeForAppleScript(noteId)}"
  return body of theNote
end tell`;

  return runAppleScriptMulti(script);
}

// Get note metadata by ID
function getNoteMeta(noteId) {
  const escapedId = escapeForAppleScript(noteId);
  const script = `
tell application "Notes"
  set theNote to note id "${escapedId}"
  set noteTitle to name of theNote
  set noteMod to modification date of theNote
  set noteCreated to creation date of theNote
  set noteFolder to "Unknown"
  repeat with f in folders
    repeat with n in notes of f
      if id of n is "${escapedId}" then
        set noteFolder to name of f
        exit repeat
      end if
    end repeat
    if noteFolder is not "Unknown" then exit repeat
  end repeat
  return noteTitle & "|||" & noteFolder & "|||" & (noteMod as string) & "|||" & (noteCreated as string)
end tell`;

  const result = runAppleScriptMulti(script);
  const [title, folder, modified, created] = result.split('|||');
  return { id: noteId, title, folder, modified, created };
}

// Create a new note
function createNote(title, body, folderName = 'Notes') {
  const escapedTitle = escapeForAppleScript(title);
  const escapedBody = escapeForAppleScript(body);
  const escapedFolder = escapeForAppleScript(folderName);

  const script = `
tell application "Notes"
  tell folder "${escapedFolder}"
    make new note with properties {name:"${escapedTitle}", body:"${escapedBody}"}
  end tell
end tell`;

  runAppleScriptMulti(script);
}

// Append to note body
function appendToNote(noteId, text) {
  const escapedText = escapeForAppleScript(text);

  const script = `
tell application "Notes"
  set theNote to note id "${escapeForAppleScript(noteId)}"
  set body of theNote to (body of theNote) & "${escapedText}"
end tell`;

  runAppleScriptMulti(script);
}

// Replace note body
function setNoteBody(noteId, body) {
  const escapedBody = escapeForAppleScript(body);

  const script = `
tell application "Notes"
  set theNote to note id "${escapeForAppleScript(noteId)}"
  set body of theNote to "${escapedBody}"
end tell`;

  runAppleScriptMulti(script);
}

// Delete note
function deleteNote(noteId) {
  const script = `
tell application "Notes"
  delete note id "${escapeForAppleScript(noteId)}"
end tell`;

  runAppleScriptMulti(script);
}

// Move note to folder
function moveNote(noteId, destFolder) {
  const escapedFolder = escapeForAppleScript(destFolder);

  const script = `
tell application "Notes"
  set theNote to note id "${escapeForAppleScript(noteId)}"
  move theNote to folder "${escapedFolder}"
end tell`;

  runAppleScriptMulti(script);
}

// Create folder
function createFolder(name) {
  const escapedName = escapeForAppleScript(name);

  const script = `
tell application "Notes"
  make new folder with properties {name:"${escapedName}"}
end tell`;

  runAppleScriptMulti(script);
}

// Resolve title or ID to a single note
function resolveNote(titleOrId, folderName = null) {
  // Try as ID first (IDs contain x-coredata)
  if (titleOrId.includes('x-coredata')) {
    try {
      const meta = getNoteMeta(titleOrId);
      return { id: titleOrId, ...meta };
    } catch {
      // Not a valid ID, continue to title search
    }
  }

  // Search by title
  const matches = findNotesByTitle(titleOrId, folderName);

  if (matches.length === 0) {
    console.error(`Error: No note found with title "${titleOrId}"`);
    process.exit(EXIT_NOT_FOUND);
  }

  if (matches.length > 1) {
    console.error(`Error: Multiple notes found with title "${titleOrId}":`);
    matches.forEach(n => {
      console.error(`  - "${n.title}" in folder "${n.folder}"`);
    });
    console.error('\nUse --folder to specify which one, or use the note ID.');
    process.exit(EXIT_ERROR);
  }

  return matches[0];
}

// CLI Setup
program
  .name('notecli')
  .description('Non-interactive Apple Notes CLI for macOS — scriptable, composable, fast')
  .version('1.0.0');

// list command
program
  .command('list')
  .description('List all notes (title + folder + modified date)')
  .option('--folder <name>', 'Filter by folder')
  .option('--json', 'Output as JSON array')
  .option('--search <query>', 'Fuzzy search by title')
  .action((opts) => {
    try {
      let notes = getNotes(opts.folder);

      if (opts.search) {
        notes = notes.filter(n => fuzzyMatch(n.title, opts.search));
      }

      if (opts.json) {
        console.log(JSON.stringify(notes, null, 2));
      } else {
        if (notes.length === 0) {
          console.log('No notes found.');
        } else {
          notes.forEach(n => {
            console.log(`${n.title}\t[${n.folder}]\t${n.modified}`);
          });
        }
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// read command
program
  .command('read <title-or-id>')
  .description('Print note body to stdout (plain text)')
  .option('--folder <name>', 'Scope to folder')
  .option('--json', 'Include metadata in JSON output')
  .action((titleOrId, opts) => {
    try {
      const note = resolveNote(titleOrId, opts.folder);
      const body = getNoteBody(note.id);
      const plainBody = stripHtml(body);

      if (opts.json) {
        const meta = getNoteMeta(note.id);
        console.log(JSON.stringify({
          ...meta,
          body: plainBody
        }, null, 2));
      } else {
        console.log(plainBody);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// add command
program
  .command('add <title>')
  .description('Create a new note')
  .option('--body <text>', 'Note body (reads from stdin if omitted)')
  .option('--folder <name>', 'Target folder (default: Notes)', 'Notes')
  .option('--append', 'If note exists, append instead of error')
  .action(async (title, opts) => {
    try {
      let body = opts.body;
      if (!body) {
        body = await readStdin();
      }

      const existing = findNotesByTitle(title, opts.folder);

      if (existing.length > 0) {
        if (opts.append) {
          if (existing.length > 1) {
            console.error(`Error: Multiple notes found with title "${title}". Cannot append.`);
            process.exit(EXIT_ERROR);
          }
          appendToNote(existing[0].id, '\n' + body);
          console.log(`Appended to note "${title}".`);
        } else {
          console.error(`Error: Note "${title}" already exists. Use --append to append.`);
          process.exit(EXIT_ERROR);
        }
      } else {
        createNote(title, body, opts.folder);
        console.log(`Created note "${title}" in folder "${opts.folder}".`);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// edit command
program
  .command('edit <title-or-id>')
  .description('Edit an existing note')
  .option('--body <text>', 'New body (reads from stdin if omitted)')
  .option('--append', 'Append to existing body instead of replace')
  .option('--folder <name>', 'Scope to folder')
  .action(async (titleOrId, opts) => {
    try {
      const note = resolveNote(titleOrId, opts.folder);

      let body = opts.body;
      if (!body) {
        body = await readStdin();
      }

      if (opts.append) {
        appendToNote(note.id, body);
        console.log(`Appended to note "${note.title}".`);
      } else {
        setNoteBody(note.id, body);
        console.log(`Updated note "${note.title}".`);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// delete command
program
  .command('delete <title-or-id>')
  .description('Delete a note')
  .option('--folder <name>', 'Scope to folder')
  .option('--yes', 'Skip confirmation')
  .action(async (titleOrId, opts) => {
    try {
      const note = resolveNote(titleOrId, opts.folder);

      if (!opts.yes) {
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout
        });

        const answer = await new Promise((resolve) => {
          rl.question(`Delete note "${note.title}"? [y/N] `, resolve);
        });
        rl.close();

        if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
          console.log('Cancelled.');
          process.exit(EXIT_SUCCESS);
        }
      }

      deleteNote(note.id);
      console.log(`Deleted note "${note.title}".`);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// folders command
program
  .command('folders')
  .description('List all folders')
  .option('--json', 'Output as JSON')
  .action((opts) => {
    try {
      const folders = getFolders();

      if (opts.json) {
        console.log(JSON.stringify(folders, null, 2));
      } else {
        if (folders.length === 0) {
          console.log('No folders found.');
        } else {
          folders.forEach(f => console.log(f));
        }
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// move command
program
  .command('move <title-or-id> <destination-folder>')
  .description('Move note to another folder')
  .action((titleOrId, destFolder, opts) => {
    try {
      const note = resolveNote(titleOrId);
      moveNote(note.id, destFolder);
      console.log(`Moved "${note.title}" to folder "${destFolder}".`);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

// new-folder command
program
  .command('new-folder <name>')
  .description('Create a new folder')
  .action((name) => {
    try {
      createFolder(name);
      console.log(`Created folder "${name}".`);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(EXIT_ERROR);
    }
  });

program.parse();
