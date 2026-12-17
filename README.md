# SPEEDING website

Landing page + admin panel (`/admin`) to upload the Windows installer (.exe). Node + Express + PostgreSQL.
Files are stored in Postgres in 4 MB chunks (works on Render without a disk).

## Run locally
```
npm install
set DATABASE_URL=postgres://user:pass@localhost:5432/speeding
set ADMIN_PASSWORD=your-password
npm start
```

## Deploy on Render
1. Push this folder to a GitHub repo.
2. Render → New → Blueprint → choose the repo (uses `render.yaml`: web service + Postgres).
3. When asked, set `ADMIN_PASSWORD`.
4. Open `https://<your-app>.onrender.com/admin`, log in, upload the EXE.

## Screenshots & video
In `/admin` → "صور وفيديو البرنامج": upload png/jpg/webp/gif (max 15 MB) and mp4/webm (max 200 MB).
They are stored in Postgres (`media`, `media_chunks`), streamed with HTTP Range support (so video seeks work),
and shown on the home page (video player + screenshots strip with lightbox). Delete them from the same panel.
Tip: compress the video (H.264 mp4, ~720p) to save database space.

## Browser extension
In `/admin` choose file type "الإضافة" and upload a `.zip` / `.crx` / `.7z`. The home page then shows an extension section
with a download button (`/download/latest-extension`) and install steps. Prefer `.zip` (browsers/Windows open it without extra tools).
