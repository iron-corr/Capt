# Capt — Voice-First Idea Capture PWA for Galaxy S26

An installable, offline-first, AMOLED Minimal Dark Progressive Web App designed for fast one-handed voice & text idea capture on a **Samsung Galaxy S26**, hosted on **GitHub Pages**.

## Features
- **Voice-First Capture (Main):** Records local audio (`MediaRecorder`) with a real-time 36-bar OLED waveform + live speech-to-text (`Web Speech API`), saving both transcript and audio clip locally in **IndexedDB**.
- **Text Capture (Secondary):** Instant bottom-sheet composer with automatic inline `#hashtag` extraction.
- **Idea Threads & Organization:** Pin, Archive (with Undo), filter by status (`Spark`, `Exploring`, `Actionable`, `Parked`) or `#tags`, thumb-zone search, Spark Review resurfacing card, and chronological voice/text follow-ups.
- **Offline-First Cloud Sync:** Saves locally first with a stable `clientUuid`, then pushes automatically to your cloud API/webhook (JSON-only or `multipart/form-data` with audio clips) whenever online.
- **Zero-Build Static App:** Works directly from GitHub Pages with full offline caching (`sw.js`) and PWA Home Screen App Shortcuts (`?action=record` and `?action=text`).

## Install on Your Samsung Galaxy S26
1. Open your GitHub Pages HTTPS URL (`https://<your-username>.github.io/<repo-name>/`) in **Chrome** (recommended for best live speech-to-text) or **Samsung Internet**.
2. Tap the browser menu (**⋮**) → **Add to Home screen** → **Install**.
3. Spark now launches full-screen in true AMOLED black like a native app.
4. **Long-press the Spark icon** on your S26 Home Screen to access the **Voice Spark** and **Text Spark** direct shortcuts (you can also drag **Voice Spark** onto your Home Screen for 1-tap instant recording!).

## Deploy Free on GitHub Pages
1. Create a public GitHub repository (e.g. `spark-voice`) and push the contents of this folder to `main`.
2. In your repository on GitHub, go to **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch** → branch `main` → folder `/ (root)` → **Save**.
4. Wait ~30–60 seconds and open your live `https://<username>.github.io/spark-voice/` URL on your Galaxy S26.
