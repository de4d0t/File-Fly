import fs from 'fs';
import path from 'path';
import { ZipArchive } from 'archiver';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const unpackedDir = path.join(rootDir, 'dist-app', 'win-unpacked');
const outputZipPath = path.join(rootDir, 'dist-app', 'FileFly.zip');

if (!fs.existsSync(unpackedDir)) {
  console.error('❌ Could not find dist-app/win-unpacked. Run electron-builder first.');
  process.exit(1);
}

if (fs.existsSync(outputZipPath)) {
  fs.unlinkSync(outputZipPath);
}

console.log('📦 Creating clean portable archive: dist-app/FileFly.zip ...');

const output = fs.createWriteStream(outputZipPath);
const archive = new ZipArchive({ zlib: { level: 9 } });

output.on('close', () => {
  const sizeMB = (archive.pointer() / (1024 * 1024)).toFixed(2);
  console.log(`✅ Built dist-app/FileFly.zip (${sizeMB} MB) successfully!`);
});

archive.on('error', (err) => {
  console.error('❌ Failed to create FileFly.zip:', err);
  process.exit(1);
});

archive.pipe(output);

// Place all unpacked files neatly inside a top-level "FileFly/" folder
archive.directory(unpackedDir, 'FileFly');

await archive.finalize();
