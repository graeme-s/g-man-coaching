// Lightweight sanity check for index.html (it is never edited by this script).
// Fails on obvious breakage: missing doctype, unbalanced main tags,
// or inline JavaScript that does not parse.
import fs from 'node:fs';

const html = fs.readFileSync('index.html', 'utf8');
const problems = [];

if (!/<!doctype html>/i.test(html)) problems.push('missing <!doctype html>');

for (const tag of ['html', 'head', 'body', 'script', 'style']) {
  const opens = (html.match(new RegExp(`<${tag}[\\s>]`, 'gi')) || []).length;
  const closes = (html.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
  if (opens !== closes) problems.push(`<${tag}> opened ${opens}x but closed ${closes}x`);
}

// Parse (not run) every inline <script> block.
const inline = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let match;
while ((match = inline.exec(html))) {
  try {
    new Function(match[1]);
  } catch (e) {
    problems.push(`inline script has a syntax error: ${e.message}`);
  }
}

if (problems.length) {
  console.error('index.html check failed:\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('index.html check passed');
