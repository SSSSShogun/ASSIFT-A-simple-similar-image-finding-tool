# ASSIFT - A simple similar image finding tool

[English](README.md) | [中文](README.zh-CN.md)

An easy-to-use similar image finder

## Features

- Directory-based image similarity compare
- Auto grouping and auto selecting
- Similar image download and deletion
- Built-in image preview

## Quick start

### Environment

- windows 10+
- Node.js 20+
- npm

### Run portable

```
Download ASSIFT-VERSION-portal.exe from release section and run

If encounter launch failure, try run with admin previlege 

or

Download launcher: ASSIFT-optional-launcher.exe, place at same level and run
```

### Run on browser

```
git clone https://github.com/SSSSShogun/ASSIFT-A-simple-similar-image-finding-tool.git

npm install

npm run build

npm start

Vist http://localhost:3000 / http://127.0.0.1:3000 on your browser
```

### Build portable

```
npm install

npm run release
```

### How to

#### Input area

![input](./docs/input.png)

- Click "add folder" to add directories
- Click menu icon to reveal added folders
- Click language abbrev to switch between CHN/ENG
- Click on thumbs to expand original image

#### Result area

![result](./docs/result.png)

- Use "config" button to adjust sampling size and similarity threshold
- Use "Calculate" to start comparing
- Click the check box of a similar img to mark them as selected
- use "Auto-select" to auto mark the similar images
- use "Clear" to unmark all images
- "Download" will download all selected images
- "Delete" permanently removes selected images

## Performance

Tested on a win10 21h2 virtual machine having 4 cores and 6GB ram. Host machine has 14700k@4.8Ghz HT-off. App uses up to 8 workers.

- Approx 88MB mem used when no images are loaded
- Loading 2750 images (6.2GB total). It took around 33s to create all thumbnails; Mem usage went to around 163MB
- Calculating similarity with 128 sampling sise (max) takes around 68s, long-term memory usage is approximately 320 MB, with brief spikes reaching 500 MB and 900 MB.

BTW: In hybrid cpus, the default windows power setting MIGHT make wokers run on E-cores, changing power setting or bringing the terminal/app to front would address it.

## TODO

- Add folder name to auto selection factors
- Thumbnails and pHash calculation optimisation
- Move to recycle bin instead of permanent deletion
- ......

## ChangeLog

- 1.2.0

  Fixed a bug that sometimes nullify thumb cache

  Added clear cache option to menu (portable)

  Optimised thumb cache reading process

- 1.1.0

  Caching for calculated phash

  Better action notification

- 1.0.2

  Optimised thumbnail generation and caching efficiency
  
- 1.0.1

  Fixed a bug that would unexpectedly make files occupied.

- 1.0.0

  add portable app (Electron)

- Initial release

  Basic web app

## Licensing

MIT License
