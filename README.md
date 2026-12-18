<img src="icons/share.png" alt="Narrately: any document, read aloud, even with your screen off" width="640" />

# Narrately

Add a PDF, Word document or text file and listen to it. Lock your phone, switch apps, go offline: it keeps reading. Free, in your browser.

**Open the app:** https://sultanast01.github.io/Narrately/

If it's useful to you, a star on this repo helps other people find it.

## What it does

- Reads PDF, DOCX and TXT files, or any text you paste in
- Keeps playing in the background and on the lock screen, with a saved voice (63 MB, downloaded once, resumes if your connection drops)
- Works offline once a voice is saved
- Follows along in the text; tap any passage to hear it
- Remembers your place, with speed control and a sleep timer
- Light and dark themes, and installs to your home screen

## Your documents

Without an account, documents stay on your device. If you sign in, their text is saved to your account so your library follows you between devices. Saved voices make speech on your device. Built-in device voices are provided by your browser, and some browsers process those online.

## How background playback works

Phones silence the browser's built-in `speechSynthesis` when you leave the page. So `voice-worker.js` runs a [Piper](https://github.com/rhasspy/piper) voice on the device with ONNX Runtime, away from the main thread. The app joins the result into stretches of up to three minutes of real audio, keeps about ten minutes ready, and plays it through an `<audio>` element, which phones treat like a podcast.

## Files

| File | What it's for |
| --- | --- |
| `index.html`, `styles.css`, `app.js` | The app |
| `voice-worker.js` | Downloads voices and makes speech |
| `sw.js` | Offline support |
| `config.js` | Supabase URL and publishable key |
| `vendor/`, `fonts/`, `samples/`, `icons/` | Libraries, typefaces, voice previews, logo |

To run it locally: `python3 -m http.server`, then open http://localhost:8000.

## Credits

Voices: Alba ([CC BY 4.0](https://datashare.ed.ac.uk/handle/10283/3270)), [Jenny (Dioco)](https://github.com/dioco-group/jenny-tts-dataset), and Northern English male ([CC BY-SA 4.0](http://www.openslr.org/83/)), from the [Piper voices](https://huggingface.co/rhasspy/piper-voices) collection. Pronunciation by eSpeak NG (GPL-3.0) through phonemizer.js. Typefaces: Gabarito and Atkinson Hyperlegible Next (OFL).
