# Spotify → Navidrome

Insanely simple static web app to import Spotify playlists into Navidrome. It uses the Spotify Web API and Navidrome's `search3` endpoint.

You can use my version at [https://annikenyt.github.io/spotify-to-navidrome](https://annikenyt.github.io/spotify-to-navidrome) or download the repo and serve it yourself. It works in any modern browser, including mobile.
You will need to create your own Spotify app to get a Client ID, and you do need to input your Navidrome URL and credentials, but the app does not store them anywhere (there literally is no backend lol).
But i get that you might not want to trust a random website with your Spotify and Navidrome credentials, so here you go.


## Setup

1. **Spotify app**: create one at <https://developer.spotify.com/dashboard> (choose "Web API").
   - Add the redirect URI the app shows you, e.g. `http://127.0.0.1:8000/`.
     Spotify does not accept `localhost`; use `127.0.0.1` or an https URL.
   - Copy the **Client ID**. No client secret is needed, because the app uses PKCE.
2. **Serve the folder**. Any static host works:
   ```sh
   python3 -m http.server 8000 --bind 127.0.0.1
   ```
   Then open <http://127.0.0.1:8000/>.
   You can also put `index.html` and `app.js` on any https static host, or next to Navidrome behind
   your reverse proxy. Then register that URL as the redirect URI.
3. Enter the Client ID and your Navidrome URL, username and password, then click **Connect Spotify**.

## Use

Paste a playlist link and click **Fetch & match**. Every track gets a score:

- **≥ 80 (green)**: matched and included.
- **55–79 (yellow)**: uncertain. The best candidate is preselected but not included, so tick it if it's right.
- **otherwise (red)**: missing.

You can pick a different candidate from the dropdown for any row. Then click **Create playlist**.
If **Replace** is ticked, an existing playlist of yours with the same name gets its contents
overwritten, so you can run the import again after buying more music.

The missing list can be shown by track or grouped by album, which is handy as a shopping list.
You can copy it or download it as CSV.

## Matching

The app searches Navidrome (`search3`) for "title artist", then for the title alone. It scores
each candidate on title, artist, duration and album. It ignores suffixes such as
"- Remastered 2011" and "(feat. X)". If your Navidrome exposes ISRCs (OpenSubsonic) and an ISRC
matches, that counts as an exact match.

## Notes / limitations

- **Spotify development-mode apps** can only read playlists you own or collaborate on, not
  Spotify-made editorial or algorithmic ones like "Discover Weekly". Copy those into your own
  playlist first.
- **Mixed content**: if this page is served over https, Navidrome must be on https as well.
- Navidrome's API allows cross-origin requests, so no proxy is needed. Other Subsonic servers may
  need CORS enabled.
- Settings are kept in `localStorage`. If you tick "Remember", the app stores a salted token instead of your password.
