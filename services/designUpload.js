// ============================================================================
//  services/designUpload.js — multipart upload of design images.
//
//  Extracted from routes/designs.js so the Mongo and PostgreSQL design routers
//  share one implementation. Nothing here touches a database: files go to
//  disk and only the resulting URL is stored on the design document, so this
//  half of the route is identical under either backend.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';

const UPLOAD_ROOT = path.join(process.cwd(), 'uploads');
const UPLOAD_DIR = path.join(UPLOAD_ROOT, 'designs');

// Multer fails on the first request if the directory is missing.
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Random filename rather than the client's: an original name can carry
// traversal attempts, duplicates, or characters the filesystem dislikes.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    let ext = path.extname(file.originalname || '').toLowerCase();
    if (!/^\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(ext)) ext = '.bin';
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Only image files are allowed'));
  },
});

// POST handler for /api/designs/upload — multipart/form-data, field 'file'.
// Returns { imageUrl: '/uploads/designs/<filename>' }, which matches the
// static mount in server.js.
export function uploadDesignHandler(req, res) {
  upload.single('file')(req, res, (err) => {
    if (err) {
      console.error('Design upload error:', err.message);
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
    }
    return res.json({ imageUrl: `/uploads/designs/${req.file.filename}` });
  });
}

export default uploadDesignHandler;
