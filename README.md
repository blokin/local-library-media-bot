# Local Library Media Bot

A Discord music bot you run yourself. It plays songs from your own music
folder. When a song is missing, it can fetch it through your own Prowlarr and
SABnzbd, then queue it when it arrives. It can also play from Plex or Jellyfin.

This is an early version.

## Install

The setup page is at `http://<your server>:8790` once the app is running.
Choose a password there first, then connect your services. Keep the page on your
home network: do not open port 8790 to the internet.

### Docker

Set the folder paths in `docker-compose.yml` first. The downloads folder is only
needed for song requests.

```sh
docker compose up -d
```

### Unraid

On the Docker page, press Add Container and fill in:

| Field | Value |
|-|-|
| Name | `local-library-media-bot` |
| Repository | `ghcr.io/blokin/local-library-media-bot:latest` |
| WebUI (advanced view) | `http://[IP]:[PORT:8790]/` |

Then use "Add another Path, Port, Variable, Label or Device" for each of these:

| Type | Container | Host |
|-|-|-|
| Port | `8790` | `8790` |
| Path | `/data` | `/mnt/user/appdata/local-library-media-bot` |
| Path | `/music` | your music folder |
| Path | `/downloads` | the folder SABnzbd saves finished downloads to |

The last one is only needed for song requests.

To have the form filled in for you, run this once in the Unraid terminal, then
pick `local-library-media-bot` from the Template list in Add Container:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-local-library-media-bot.xml \
  https://raw.githubusercontent.com/blokin/local-library-media-bot/main/unraid/local-library-media-bot.xml
```

### Without Docker

You need Node.js 22.12 or newer and ffmpeg.

```sh
npm ci
npm run build
npm start
```

| Variable | Default | Meaning |
|-|-|-|
| `PORT` | `8790` | Port of the setup page |
| `DATA_DIR` | `./data` | Where settings are kept |
| `DOWNLOADS_DIR` | none | First value for the completed downloads folder |
| `MUSIC_DIR` | none | First value for your music folder |
| `FFMPEG_PATH` | `ffmpeg` | Path to ffmpeg |
| `FFPROBE_PATH` | `ffprobe` | Path to ffprobe |

## Create your Discord bot

1. Create an application in the [Discord developer page](https://discord.com/developers/applications).
2. On its Bot page, press Reset Token and copy the token.
3. Paste it into the setup page and save. The invite link appears at the top.

The bot needs no privileged intents.

## Commands

| Command | What it does |
|-|-|
| `/play` | Plays a song, or offers to request it when it is missing |
| `/queue` | Shows what is playing and what comes next |
| `/skip`, `/pause`, `/resume` | Controls the current song |
| `/remove` | Takes a song out of the queue |
| `/stop` | Clears the queue and leaves |

The bot leaves after five minutes with nothing to play. Restarting it clears the
queue. A song that was still downloading is not queued after a restart, but it
still reaches your library.

## Your music folder

The bot finds songs by their tags, and falls back to file and folder names such
as `Artist/Album/03 - Title.flac`. It keeps an index, so only the first scan is
slow: allow a minute or two for every 10,000 songs. Songs can be played while it
runs. The folder is scanned again every six hours, and Scan now on the setup page
does it at once. Links to other folders are not followed.

The bot only adds songs people request. It never changes or deletes your files.

## How song requests work

1. The song is looked up in [MusicBrainz](https://musicbrainz.org), and the person picks the right one.
2. Prowlarr is searched for the song, then for the albums it is on.
3. SABnzbd downloads the best match. A post of the song alone is preferred over a whole album.
4. The title, artist and length of each file are checked. If none fits, the next match is tried, up to four.
5. The song is tagged and saved as `Artist/Album (Year)/Title`. Existing files are never replaced.
6. The download is deleted, and the song is queued. Plex and Jellyfin are asked to scan if you connected them.

Only Usenet is supported so far.

## Your keys

Keys are stored unencrypted in `config.json` in the data folder, readable only by
the account the app runs as. The setup page never shows a saved key again.

## Development

`npm test` builds the app and runs it against stand-in servers. It needs ffmpeg.
