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
