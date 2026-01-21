# Vault Downloader

A Node.js script that automatically downloads and extracts game files from vimm.net's vault, specifically designed for Wii game backups (.wbfs files).

## Overview

This script automates the process of:
1. Fetching game information from vimm.net's vault
2. Identifying the newest version of the game
3. Downloading the game archive
4. Extracting the archive
5. Locating and moving the .wbfs file to your specified drive
6. Cleaning up temporary files

## Prerequisites

### Required
- **Node.js** (version 18.5.0 or higher recommended)
  - Check your version: `node --version`
  - Download from [nodejs.org](https://nodejs.org/)

### Optional (for extraction)
One of the following archive extractors must be installed on your system:
- `7zz` (recommended)
- `7z`
- `7za`
- `bsdtar`
- `unar`

The script will automatically detect and use the first available extractor.

**Installation examples:**
- macOS: `brew install 7zip` or `brew install unar`
- Linux: `sudo apt-get install p7zip-full` or `sudo apt-get install unar`
- Windows: Download 7-Zip from [7-zip.org](https://www.7-zip.org/)

## Installation

1. Clone or download this repository
2. Navigate to the project directory:
   ```bash
   cd vault
   ```
3. No additional npm packages are required - the script uses only Node.js built-in modules

## Usage

### Basic Command

```bash
node index.js <drivePath> <vaultId> <gameId>
```

### Arguments

- **`drivePath`** (required): The path to your destination drive/directory where the game will be saved
  - Example: `/Volumes/WiiDrive` (macOS)
  - Example: `/media/user/WiiDrive` (Linux)
  - Example: `D:\` (Windows)

- **`vaultId`** (required): The vault ID from vimm.net
  - Found in the URL: `https://vimm.net/vault/12345` → vaultId is `12345`

- **`gameId`** (required): The game ID for the .wbfs filename
  - Typically a 6-character identifier (e.g., `SMBE01`)

### Example

```bash
node index.js /Volumes/WiiDrive 12345 SMBE01
```

This will:
- Download the game from vault ID 12345
- Save it as `SMBE01.wbfs` in `/Volumes/WiiDrive/wbfs/[Game Title] [12345]/`

## How It Works

1. **Disk Space Check**: Displays available disk space on the target drive
2. **Fetch Vault Page**: Retrieves the HTML page for the specified vault ID
3. **Find Newest Version**: Parses the page to identify the newest game version based on:
   - GoodDate (most recent date)
   - VersionString
   - SortOrder
   - ID
4. **Download Archive**: Downloads the .7z archive to a temporary directory
5. **Extract Archive**: Extracts the archive using an available extractor tool
6. **Locate .wbfs File**: Finds the .wbfs file(s) in the extracted contents (selects the largest if multiple exist)
7. **Move to Destination**: Moves the .wbfs file to `wbfs/[Game Title] [vaultId]/[gameId].wbfs`
8. **Cleanup**: Removes temporary files and directories

## Output Structure

The script creates the following directory structure on your drive:

```
<drivePath>/
└── wbfs/
    └── [Game Title] [vaultId]/
        └── [gameId].wbfs
```

Example:
```
/Volumes/WiiDrive/
└── wbfs/
    └── Super Mario Bros. [12345]/
        └── SMBE01.wbfs
```

## Progress Indicators

During download, you'll see:
- A progress bar showing download percentage
- Bytes downloaded / total bytes
- Real-time updates every 100ms

Example output:
```
[=========>                    ] 45.2% 1.2 GB/2.7 GB
```

## Error Handling

The script includes robust error handling:
- **Network retries**: Automatically retries failed downloads with exponential backoff
- **Multiple fallback methods**: Tries fetch API first, then HTTPS module, then insecure TLS if needed
- **Extractor detection**: Automatically finds and uses available extraction tools
- **Clear error messages**: Provides detailed error information when something goes wrong

## Troubleshooting

### "No extractor found"
- Install one of the supported extractor tools (see Prerequisites)
- Ensure the extractor is in your system PATH

### "Could not locate allMedia/media array"
- The vault page structure may have changed
- Verify the vaultId is correct by visiting `https://vimm.net/vault/<vaultId>`
- Check that the page loads correctly in a browser

### "Failed to download" or network errors
- Check your internet connection
- The script will automatically retry, but persistent failures may indicate:
  - Server issues on vimm.net
  - Firewall/proxy blocking the connection
  - Rate limiting

### "No .wbfs file found inside the downloaded archive"
- The archive may contain a different file structure than expected
- Check the temporary extraction directory (before cleanup) to see what was extracted
- The archive might be corrupted - try downloading again

### Disk space issues
- Ensure you have enough free space on the target drive
- The script shows disk space information at startup

## Notes

- The script uses browser-like headers to avoid basic bot detection
- Temporary files are stored in `<drivePath>/tmp_vimm_extract/` during processing
- File names are sanitized to remove invalid characters for your filesystem
- The script automatically selects the newest version if multiple versions are available

## License

ISC
