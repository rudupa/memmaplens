# MemMapLens

[![Live Demo](https://img.shields.io/badge/Live%20Demo-online-3fb950?style=flat)](https://rudupa.github.io/memmaplens/)
[![License: MIT](https://img.shields.io/badge/License-MIT-a371f7?style=flat)](LICENSE)
![Vanilla JS](https://img.shields.io/badge/Built%20with-Vanilla%20JS-d29922?style=flat)

A **memory map visualizer & analyzer for embedded systems**, right in your browser. Parse ARM linker `.map` files and explore **5-level hierarchical memory layout** (Device → Logical Region → Group → Section → Symbol) with **interactive expand/collapse**, **resizable panels**, and **real-time memory usage analysis**. Click any memory node to filter entries, inspect address ranges, and drill into symbol details. Built with vanilla HTML/CSS/JavaScript — no build step, no dependencies, and **nothing is uploaded**: files are read locally with the `FileReader` API.

## Features

- **Parse `.map` files** from ARM linker (tested with GCC arm-none-eabi).
- **5-level hierarchy** — visualize the complete memory structure from physical RAM banks down to individual symbols.
- **Interactive tree** — expand/collapse individual nodes or use global expand all / collapse all controls.
- **Resizable panels** — adjust memory hierarchy panel width with a draggable divider.
- **Memory usage analysis** — percentage-based usage pills (green <50%, amber 50-89%, red ≥90%).
- **Real-time filtering** — click any hierarchy node to filter the entries table to that memory range.
- **Child count badges** — see how many symbols, sections, groups, etc. are nested under each node.
- **Edit RAM configuration** — define or override physical memory banks and address ranges.
- **Import/export** — save and load RAM configurations as JSON.
- **No horizontal scrollbars** — columns auto-size; text truncates with ellipsis when needed.
- **Dark theme** — optimized for long sessions.

## Roadmap

- [ ] Symbol search and filtering by kind (code, data, etc.).
- [ ] Memory fragmentation analysis.
- [ ] Diff two `.map` files to track symbol movement.
- [ ] Export memory layout as JSON/CSV for external analysis.

## Run it

Open the [live demo](https://rudupa.github.io/memmaplens/), then drag in a `.map` file. To run locally:

```bash
# Simple HTTP server (Python)
python -m http.server 8000
```

Then open `http://localhost:8000`. Your files never leave your machine.

## Files

| File | Purpose |
|------|---------|
| `index.html` | Page structure, file upload, memory tree, entries table, RAM editor |
| `styles.css` | Dark theme, tree styling, hierarchy badges, resizable panels |
| `app.js` | Map file parsing, hierarchy building, tree rendering, expand/collapse, filtering |

## Author

**Ritesh Udupa** — [LinkedIn](https://www.linkedin.com/in/ritesh-udupa-4b694619/) · [GitHub](https://github.com/rudupa)

## License

MIT — see [LICENSE](LICENSE).
