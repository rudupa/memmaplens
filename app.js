'use strict';

const $ = (id) => document.getElementById(id);

const state = {
  fileName: '',
  entries: [],
  sections: [],
  mode: 'map',
  showHexSize: true,
  showKB: false,
  hideDotStart: false,
  kindFilter: 'all',
  search: '',
  sort: { key: 'address', dir: 'asc' },
  selectedMemoryRegion: null,
  physicalRams: null, // null -> use built-in PHYSICAL_RAMS default
  tree: [],           // output sections -> input sections -> symbols
  logicalMemories: [],   // logical regions parsed from the MEMORY usage table
  expanded: new Set(),   // ids of expanded hierarchy nodes
  selectedNodeId: null,  // id of the selected hierarchy row
};

// Color palette for memory regions (cycled by index)
const regionColors = [
  '#FF6B6B', '#4ECDC4', '#5bc0ff', '#f2b84b', '#8f7dff',
  '#35c184', '#ff9f68', '#e06fd8', '#6fd8c4', '#d8c46f',
  '#68a5ff', '#ff6f91', '#9fd868', '#c468ff', '#68ffd8',
];

// Named hardware memory regions of the target (editable). Each output section
// / symbol is assigned to the region whose [start, end) range contains it.
const MEMORY_REGIONS = [
  { name: 'VECTORS',                start: 0x00000000, end: 0x00000100 },
  { name: 'TCM_A_RAM',              start: 0x00000100, end: 0x00010000 },
  { name: 'TCM_B_RAM',              start: 0x00080000, end: 0x00090000 },
  { name: 'MSS_L2_UNINIT_UNCACHED', start: 0x10200000, end: 0x10300000 },
  { name: 'L3_RAM',                 start: 0x80800000, end: 0x80900000 },
  { name: 'DSS_L3',                 start: 0x83000000, end: 0x83200000 },
  { name: 'EXT_MEM',                start: 0x88000000, end: 0x88300000 },
  { name: 'SHARED_RAM',             start: 0xC5000000, end: 0xC5100000 },
];

// Configurable physical RAM banks of the target. Each bank has a base address
// and capacity in bytes; logical sections whose address falls inside a bank
// are mapped into it to build that bank's memory map.
const PHYSICAL_RAMS = [
  { name: 'TCMA_RAM',   start: 0x00000000, size: 0x00010000 },
  { name: 'TCMB_RAM',   start: 0x00080000, size: 0x00010000 },
  { name: 'MSS_L2',     start: 0x10200000, size: 0x00100000 },
  { name: 'DSP_L2',     start: 0x80800000, size: 0x00040000 },
  { name: 'MSS_MBOX',   start: 0x83100000, size: 0x00001000 },
  { name: 'DSS_L3',     start: 0x88000000, size: 0x00280000 },
  { name: 'MSS_RETRAM', start: 0xC5000000, size: 0x00011000 },
];

// Full 32-bit address space bounds (top -> bottom of the vertical strip)
const ADDR_SPACE_MIN = 0x00000000;
const ADDR_SPACE_MAX = 0xFFFFFFFF;

// Source of memory contents: parsed output sections, else symbol entries (ELF).
function getMemoryRegionSource() {
  if (state.sections && state.sections.length > 0) return state.sections;
  return (state.entries || []).filter((e) => e.address != null && e.size > 0);
}

// Merge a list of [start, end) intervals and return their total covered size.
function coveredSize(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start);
  let used = 0;
  let curStart = null;
  let curEnd = null;
  for (const seg of sorted) {
    if (curEnd === null || seg.start > curEnd) {
      if (curEnd !== null) used += curEnd - curStart;
      curStart = seg.start;
      curEnd = seg.end;
    } else {
      curEnd = Math.max(curEnd, seg.end);
    }
  }
  if (curEnd !== null) used += curEnd - curStart;
  return used;
}

// Build named memory regions across the full address space. Sections that fall
// outside every predefined region are grouped into auto regions (by gap) so
// nothing is lost.
function buildAddressSpaceRegions() {
  const source = [...getMemoryRegionSource()]
    .filter((e) => e.address != null && e.size > 0)
    .map((e) => ({ name: e.name, start: e.address, end: e.address + e.size, kind: e.kind }))
    .sort((a, b) => a.start - b.start);

  // Clone predefined regions with a contents bucket.
  const regions = MEMORY_REGIONS.map((r) => ({ ...r, defined: true, contents: [] }));
  const leftovers = [];

  for (const sec of source) {
    const host = regions.find((r) => sec.start >= r.start && sec.start < r.end);
    if (host) host.contents.push(sec);
    else leftovers.push(sec);
  }

  // Group leftovers into auto regions using an address-gap threshold.
  const GAP = 0x10000;
  let auto = null;
  for (const sec of leftovers) {
    if (!auto || sec.start - auto.end > GAP) {
      auto = { name: `MEM @${formatHex(sec.start)}`, start: sec.start, end: sec.end, defined: false, contents: [] };
      regions.push(auto);
    }
    auto.contents.push(sec);
    auto.end = Math.max(auto.end, sec.end);
  }

  // Keep only regions that actually contain something, ordered by address.
  const active = regions
    .filter((r) => r.contents.length > 0)
    .sort((a, b) => a.start - b.start);

  active.forEach((r, idx) => {
    r.color = regionColors[idx % regionColors.length];
    r.used = coveredSize(r.contents);
  });

  return active;
}

// Map logical sections into the configured physical RAM banks.
function getPhysicalRamsConfig() {
  return state.physicalRams && state.physicalRams.length ? state.physicalRams : PHYSICAL_RAMS;
}

function buildPhysicalRams() {
  const source = [...getMemoryRegionSource()]
    .filter((e) => e.address != null && e.size > 0)
    .map((e) => ({ name: e.name, start: e.address, end: e.address + e.size }));

  return getPhysicalRamsConfig().map((ram, idx) => {
    const end = ram.start + ram.size;
    const contents = source
      .filter((s) => s.start >= ram.start && s.start < end)
      .sort((a, b) => a.start - b.start);
    return {
      ...ram,
      end,
      contents,
      used: coveredSize(contents),
      color: regionColors[idx % regionColors.length],
    };
  });
}

function parseHexInt(value) {
  if (!value) return NaN;
  return Number.parseInt(value, 16);
}

function formatHex(value) {
  return `0x${Number(value >>> 0).toString(16).padStart(8, '0')}`;
}

function formatAddress(value) {
  if (value == null || Number.isNaN(value)) return '';
  if (value === 0) return '0';
  return formatHex(value);
}

function formatSize(value) {
  if (value == null || Number.isNaN(value)) return '';
  if (value === 0) return state.showKB ? '0 KB' : '0';

  const scaled = state.showKB ? value / 1024 : value;
  if (state.showHexSize) {
    const n = state.showKB ? Math.floor(scaled) : value;
    return state.showKB ? `${formatHex(n)} KB` : formatHex(n);
  }
  const dec = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(2).replace(/\.00$/, '');
  return state.showKB ? `${dec} KB` : dec;
}

function getU16(view, off, little) { return view.getUint16(off, little); }
function getU32(view, off, little) { return view.getUint32(off, little); }
function getU64(view, off, little) {
  const lo = view.getUint32(off + (little ? 0 : 4), little);
  const hi = view.getUint32(off + (little ? 4 : 0), little);
  return hi * 4294967296 + lo;
}

function readCString(bytes, off) {
  let i = off;
  while (i < bytes.length && bytes[i] !== 0) i += 1;
  return new TextDecoder('utf-8').decode(bytes.slice(off, i));
}

function classifyElfSection(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('.text') || n.includes('text') || n.includes('_code') || n.endsWith('_code')) return 'text';
  if (n.startsWith('.rodata') || n.includes('rodata') || n.includes('const') || n.includes('_rom')) return 'rodata';
  if (n.startsWith('.bss') || n.includes('bss') || n.includes('uninit') || n.includes('noinit')) return 'bss';
  if (n.startsWith('.data') || n.includes('data')) return 'data';
  return 'other';
}

function classifyMapEntry(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('text') || n.includes('code') || n.includes('startup')) return 'text';
  if (n.includes('rodata') || n.includes('const') || n.includes('rom')) return 'rodata';
  if (n.includes('bss') || n.includes('uninit') || n.includes('noinit') || n.includes('stack')) return 'bss';
  if (n.includes('data') || n.includes('init')) return 'data';
  return 'other';
}

function parseElfFile(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 64) return [];
  if (!(bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46)) return [];

  const elfClass = bytes[4];
  const elfData = bytes[5];
  const little = elfData === 1;
  if (elfClass !== 1 && elfClass !== 2) return [];
  if (elfData !== 1 && elfData !== 2) return [];

  const is64 = elfClass === 2;
  const eShoff = is64 ? getU64(view, 0x28, little) : getU32(view, 0x20, little);
  const eShentsize = is64 ? getU16(view, 0x3a, little) : getU16(view, 0x2e, little);
  const eShnum = is64 ? getU16(view, 0x3c, little) : getU16(view, 0x30, little);
  const eShstrndx = is64 ? getU16(view, 0x3e, little) : getU16(view, 0x32, little);

  if (!eShoff || !eShentsize || !eShnum) return [];

  const sections = [];
  for (let i = 0; i < eShnum; i++) {
    const base = eShoff + i * eShentsize;
    if (base + eShentsize > bytes.length) break;
    const shName = getU32(view, base + 0x00, little);
    const shType = getU32(view, base + 0x04, little);
    const shOffset = is64 ? getU64(view, base + 0x18, little) : getU32(view, base + 0x10, little);
    const shSize = is64 ? getU64(view, base + 0x20, little) : getU32(view, base + 0x14, little);
    const shLink = is64 ? getU32(view, base + 0x28, little) : getU32(view, base + 0x18, little);
    const shEntsize = is64 ? getU64(view, base + 0x38, little) : getU32(view, base + 0x24, little);
    const shAddr = is64 ? getU64(view, base + 0x10, little) : getU32(view, base + 0x0c, little);
    sections.push({ shName, shType, shOffset, shSize, shLink, shEntsize, shAddr, name: '' });
  }

  if (!sections[eShstrndx]) return [];
  const shstr = sections[eShstrndx];
  const shstrBytes = bytes.slice(shstr.shOffset, shstr.shOffset + shstr.shSize);
  for (const sec of sections) {
    sec.name = sec.shName < shstrBytes.length ? readCString(shstrBytes, sec.shName) : '';
  }

  const out = [];
  const seen = new Set();
  for (const sec of sections) {
    if (sec.shType !== 2 && sec.shType !== 11) continue;
    if (!sec.shEntsize) continue;
    const strSec = sections[sec.shLink];
    if (!strSec) continue;

    const strBytes = bytes.slice(strSec.shOffset, strSec.shOffset + strSec.shSize);
    const count = Math.floor(sec.shSize / sec.shEntsize);
    for (let i = 0; i < count; i++) {
      const base = sec.shOffset + i * sec.shEntsize;
      if (base + sec.shEntsize > bytes.length) break;

      let stName;
      let stShndx;
      let stValue;
      let stSize;
      if (is64) {
        stName = getU32(view, base + 0x00, little);
        stShndx = getU16(view, base + 0x06, little);
        stValue = getU64(view, base + 0x08, little);
        stSize = getU64(view, base + 0x10, little);
      } else {
        stName = getU32(view, base + 0x00, little);
        stValue = getU32(view, base + 0x04, little);
        stSize = getU32(view, base + 0x08, little);
        stShndx = getU16(view, base + 0x0e, little);
      }

      if (!stName || !stSize) continue;
      if (stShndx === 0 || stShndx >= sections.length) continue;

      const name = stName < strBytes.length ? readCString(strBytes, stName) : '';
      if (!name || name.startsWith('$')) continue;

      const secName = sections[stShndx].name;
      const kind = classifyElfSection(secName);
      if (kind === 'other') continue;

      const key = `${name}|${stValue}|${stSize}`;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({
        name,
        address: stValue,
        size: stSize,
        kind,
      });
    }
  }

  return out;
}

function parseMapFile(text) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  let inMemoryMap = false;

  const outputRe = /^(\S+)\s+([0-9a-fA-F]{8,16})\s+([0-9a-fA-F]{8,16})(?:\s+.*)?$/;

  for (const line of lines) {
    if (!inMemoryMap) {
      if (line.includes('Link Editor Memory Map')) inMemoryMap = true;
      continue;
    }

    const m = line.match(outputRe);
    if (!m) continue;
    if (line.startsWith(' ') || line.startsWith('\t')) continue;

    const name = m[1];
    if (name.toLowerCase() === 'section' || name.toLowerCase() === 'output') continue;

    const address = parseHexInt(m[2]);
    const size = parseHexInt(m[3]);
    if (!Number.isFinite(address) || !Number.isFinite(size)) continue;

    entries.push({
      name,
      address,
      size,
      kind: classifyMapEntry(name),
    });
  }

  return entries;
}

// Parse only the top-level OUTPUT SECTIONS (the real memory regions).
// In the dld map format these appear at column 0, are followed by their
// address + size only, and are preceded by a blank line (unlike column-0
// symbols, which are not). This distinguishes regions from symbols.
function parseOutputSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let inMemoryMap = false;
  let prevBlank = true;

  const sectionRe = /^(\S+)\s+([0-9a-fA-F]{8,16})\s+([0-9a-fA-F]{8,16})\s*$/;

  for (const line of lines) {
    if (!inMemoryMap) {
      if (line.includes('Link Editor Memory Map')) inMemoryMap = true;
      continue;
    }

    if (line.trim() === '') { prevBlank = true; continue; }

    const isColumnZero = !line.startsWith(' ') && !line.startsWith('\t');
    const m = line.match(sectionRe);
    if (isColumnZero && m && prevBlank) {
      const name = m[1];
      const lname = name.toLowerCase();
      if (lname !== 'section' && lname !== 'output') {
        const address = parseHexInt(m[2]);
        const size = parseHexInt(m[3]);
        if (Number.isFinite(address) && Number.isFinite(size) && size > 0) {
          sections.push({ name, address, size, kind: classifyMapEntry(name) });
        }
      }
    }
    prevBlank = false;
  }

  return sections;
}

// Parse the memory map into a hierarchy: output section -> input section ->
// symbol. Output sections sit at column 0 preceded by a blank line; input
// sections carry a trailing object-file path; the remaining addressed lines
// are symbols belonging to the current input section.
function parseMapHierarchy(text) {
  const lines = text.split(/\r?\n/);
  let inMap = false;
  let prevBlank = true;
  const outputs = [];
  let curOut = null;
  let curIn = null;

  const withFile = /^(\s*)(\S+)\s+([0-9a-fA-F]{8,16})\s+([0-9a-fA-F]{8,16})\s+(\S.*)$/;
  const noFile = /^(\s*)(\S+)\s+([0-9a-fA-F]{8,16})\s+([0-9a-fA-F]{8,16})\s*$/;

  for (const line of lines) {
    if (!inMap) {
      if (line.includes('Link Editor Memory Map')) inMap = true;
      continue;
    }
    if (line.trim() === '') { prevBlank = true; continue; }

    const colZero = !/^\s/.test(line);

    let m = line.match(withFile);
    if (m) {
      const name = m[2];
      const lname = name.toLowerCase();
      if (lname !== 'section' && lname !== 'output' && curOut) {
        const start = parseHexInt(m[3]);
        const size = parseHexInt(m[4]);
        if (Number.isFinite(start) && Number.isFinite(size)) {
          curIn = { name, start, size, end: start + size, file: m[5].trim(), symbols: [] };
          curOut.inputs.push(curIn);
        }
      }
      prevBlank = false;
      continue;
    }

    m = line.match(noFile);
    if (m) {
      const name = m[2];
      const lname = name.toLowerCase();
      if (lname !== 'section' && lname !== 'output') {
        const start = parseHexInt(m[3]);
        const size = parseHexInt(m[4]);
        if (Number.isFinite(start) && Number.isFinite(size)) {
          if (colZero && prevBlank) {
            if (size > 0) {
              curOut = { name, start, size, end: start + size, kind: classifyMapEntry(name), inputs: [] };
              outputs.push(curOut);
            } else {
              curOut = null;
            }
            curIn = null;
          } else if (!name.startsWith('$')) {
            const sym = { name, start, size, end: start + size };
            if (curIn) curIn.symbols.push(sym);
            else if (curOut) curOut.inputs.push({ name, start, size, end: start + size, file: '', symbols: [] });
          }
        }
      }
    }
    prevBlank = false;
  }

  outputs.sort((a, b) => a.start - b.start);
  for (const o of outputs) {
    o.inputs.sort((a, b) => a.start - b.start);
    for (const i of o.inputs) i.symbols.sort((a, b) => a.start - b.start);
  }
  return outputs;
}

// Parse the "MEMORY usage analyzer" table, e.g.:
//   Address    Size        Used       Holes     Name
//   0x8c       0xff68      63014(96%) 0x122     TCM_A_RAM
// Returns every logical memory region with its address range and usage.
function parseLogicalMemories(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTable = false;
  const rowRe = /^\s*(0x[0-9a-fA-F]+|0)\s+(0x[0-9a-fA-F]+|0)\s+(\d+)\(\s*\d+%\)\s+(0x[0-9a-fA-F]+|0)\s+(\S.*?)\s*$/;

  for (const line of lines) {
    if (!inTable) {
      if (/^\s*Address\s+Size\s+Used\s+Holes\s+Name/.test(line)) inTable = true;
      continue;
    }
    if (/^\s*=+\s*$/.test(line)) continue;
    if (line.trim() === '') break; // table ends at the first blank line

    const m = line.match(rowRe);
    if (!m) break; // stop once rows stop matching

    const start = parseHexInt(m[1]);
    const size = parseHexInt(m[2]);
    const used = Number.parseInt(m[3], 10);
    const holes = parseHexInt(m[4]);
    const name = m[5].trim();
    if (Number.isFinite(start) && Number.isFinite(size) && size > 0) {
      out.push({ name, start, end: start + size, size, used, holes });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}


function buildMemoryIntervals() {
  if (!state.entries || state.entries.length === 0) return [];
  
  // Create intervals from entries with symbol tracking
  const intervals = [];
  const entriesWithData = state.entries.filter(e => e.address != null && e.size > 0);
  
  // Create individual intervals for each symbol, tracking overlaps
  for (const entry of entriesWithData) {
    intervals.push({
      start: entry.address,
      end: entry.address + entry.size,
      kind: entry.kind,
      symbols: [entry.name],
    });
  }
  
  intervals.sort((a, b) => a.start - b.start);
  
  if (intervals.length === 0) return [];
  
  // Merge overlapping intervals and track overlapping symbols
  const merged = [];
  let current = { 
    start: intervals[0].start,
    end: intervals[0].end,
    kind: intervals[0].kind,
    symbols: [...intervals[0].symbols],
  };
  
  for (let i = 1; i < intervals.length; i++) {
    const next = intervals[i];
    if (next.start <= current.end) {
      // Overlapping - merge and track symbols
      for (const sym of next.symbols) {
        if (!current.symbols.includes(sym)) {
          current.symbols.push(sym);
        }
      }
      current.end = Math.max(current.end, next.end);
    } else {
      // Gap found - save current and start new
      merged.push(current);
      current = {
        start: next.start,
        end: next.end,
        kind: next.kind,
        symbols: [...next.symbols],
      };
    }
  }
  merged.push(current);
  
  return merged;
}

function getSymbolsInRegion(startAddr, endAddr) {
  // Get all symbols that overlap with the given region
  return state.entries.filter(e => {
    if (!e.address || e.size == null) return false;
    const symStart = e.address;
    const symEnd = e.address + e.size;
    // Check if symbol overlaps with region
    return !(symEnd <= startAddr || symStart >= endAddr);
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Build the full memory hierarchy as a nested tree:
// Device (physical bank) -> Logical region -> Group (output section) ->
// Section (input section) -> Symbol. Banks come from the configured RAM list;
// logical regions come from the parsed MEMORY-usage table (all regions are
// shown, even empty ones); groups/sections/symbols come from the linker map.
function buildHierarchyTree() {
  const banks = getPhysicalRamsConfig().map((r, i) => ({
    name: r.name, start: r.start, end: r.start + r.size, size: r.size,
    color: regionColors[i % regionColors.length],
  }));

  const regions = (state.logicalMemories && state.logicalMemories.length)
    ? state.logicalMemories.map((r, i) => ({ ...r, color: regionColors[i % regionColors.length] }))
    : MEMORY_REGIONS.map((r, i) => ({
        name: r.name, start: r.start, end: r.end, size: r.end - r.start,
        used: null, color: regionColors[i % regionColors.length],
      }));

  const groups = state.tree || [];

  const findBank = (addr) => banks.find((b) => addr >= b.start && addr < b.end) || null;
  const findRegion = (addr) => regions.find((r) => addr >= r.start && addr < r.end) || null;
  const bankKey = (b) => (b ? `${b.start}|${b.name}` : 'unmapped');

  const bankNodes = new Map();
  const ensureBank = (bank) => {
    const bk = bankKey(bank);
    let node = bankNodes.get(bk);
    if (!node) {
      node = {
        id: `phys|${bk}`, level: 'Device',
        name: bank ? bank.name : 'Unmapped device',
        start: bank ? bank.start : 0,
        end: bank ? bank.end : 0,
        size: bank ? bank.size : 0,
        color: bank ? bank.color : '#6f8092',
        children: [],
      };
      bankNodes.set(bk, node);
    }
    return node;
  };

  // One region node per logical memory, attached to its containing bank.
  const regionNodeByRef = new Map();
  for (const region of regions) {
    const bankNode = ensureBank(findBank(region.start));
    const regionNode = {
      id: `logical|${region.start}|${region.name}`, level: 'Logical',
      name: region.name, start: region.start, end: region.end, size: region.size,
      used: region.used, color: region.color, children: [],
    };
    bankNode.children.push(regionNode);
    regionNodeByRef.set(region, regionNode);
  }

  // Attach each group (with its sections/symbols) to its region by start addr.
  let unmappedRegion = null;
  for (const g of groups) {
    const region = findRegion(g.start);
    let regionNode = region ? regionNodeByRef.get(region) : null;
    if (!regionNode) {
      if (!unmappedRegion) {
        const bankNode = ensureBank(null);
        unmappedRegion = {
          id: 'logical|unmapped', level: 'Logical', name: 'Unmapped region',
          start: g.start, end: g.end, size: 0, used: null, children: [],
        };
        bankNode.children.push(unmappedRegion);
      }
      regionNode = unmappedRegion;
    }
    regionNode.children.push({
      id: `group|${g.start}|${g.name}`, level: 'Group',
      name: g.name, start: g.start, end: g.end, size: g.size,
      children: (g.inputs || []).map((sec) => ({
        id: `section|${sec.start}|${sec.name}`, level: 'Section',
        name: sec.name, start: sec.start, end: sec.end, size: sec.size,
        children: (sec.symbols || []).map((sym) => ({
          id: `symbol|${sym.start}|${sym.name}`, level: 'Symbol',
          name: sym.name, start: sym.start, end: sym.end, size: sym.size,
          children: [],
        })),
      })),
    });
  }

  const byAddr = (a, b) => a.start - b.start;
  const roots = [...bankNodes.values()].sort(byAddr);
  for (const bank of roots) {
    bank.children.sort(byAddr);
    for (const region of bank.children) {
      region.children.sort(byAddr);
      for (const group of region.children) {
        group.children.sort(byAddr);
        for (const section of group.children) section.children.sort(byAddr);
      }
    }
  }
  return roots;
}

const LEVEL_CLASS = {
  Device: 'lvl-device', Logical: 'lvl-logical', Group: 'lvl-group',
  Section: 'lvl-section', Symbol: 'lvl-symbol',
};

// Render the hierarchy into the tree-table, honoring expand/collapse state.
function renderMemoryMap() {
  const body = $('memTreeBody');
  if (!body) return;
  const tree = buildHierarchyTree();
  const rows = [];
  const walk = (nodes, depth) => {
    for (const n of nodes) {
      const hasKids = n.children && n.children.length > 0;
      const isOpen = state.expanded.has(n.id);
      rows.push(treeTableRow(n, depth, hasKids, isOpen));
      if (hasKids && isOpen) walk(n.children, depth + 1);
    }
  };
  walk(tree, 0);
  body.innerHTML = rows.join('') ||
    '<tr><td colspan="3" class="col-empty">No memory map loaded</td></tr>';
  attachTreeHandlers();
}

function treeTableRow(node, depth, hasKids, isOpen) {
  const selected = state.selectedNodeId === node.id;
  const pad = 6 + depth * 18;
  const toggle = hasKids
    ? `<button class="tree-toggle" data-toggle="${esc(node.id)}" title="${isOpen ? 'Collapse' : 'Expand'}">${isOpen ? '−' : '+'}</button>`
    : '<span class="tree-toggle tree-toggle-empty"></span>';
  const badge = `<span class="lvl-badge ${LEVEL_CLASS[node.level] || ''}">${node.level}</span>`;
  const count = hasKids ? `<span class="tree-count">${node.children.length}</span>` : '';
  let usage = '';
  if (node.used != null && node.size > 0) {
    const pct = Math.min(100, Math.round((node.used / node.size) * 100));
    const cls = pct >= 90 ? 'use-hi' : pct >= 50 ? 'use-mid' : 'use-lo';
    usage = `<span class="tree-use ${cls}" title="Used ${formatSize(node.used)} of ${formatSize(node.size)}">${pct}%</span>`;
  }
  return `<tr class="tree-row ${selected ? 'tree-row-sel' : ''}" data-node="${esc(node.id)}" data-start="${node.start}" data-end="${node.end}">
      <td class="tree-name-cell" style="padding-left:${pad}px">${toggle}${badge}<span class="tree-name" title="${esc(node.name)}">${esc(node.name)}</span>${count}${usage}</td>
      <td class="mono tree-addr">${formatAddress(node.start)}</td>
      <td class="mono tree-size">${formatSize(node.size)}</td>
    </tr>`;
}

function attachTreeHandlers() {
  const body = $('memTreeBody');
  if (!body) return;
  body.querySelectorAll('.tree-toggle[data-toggle]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = el.dataset.toggle;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderMemoryMap();
    });
  });
  body.querySelectorAll('.tree-row[data-node]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.tree-toggle')) return;
      const id = row.dataset.node;
      if (state.selectedNodeId === id) {
        state.selectedNodeId = null;
        state.selectedMemoryRegion = null;
      } else {
        state.selectedNodeId = id;
        state.selectedMemoryRegion = { start: Number(row.dataset.start), end: Number(row.dataset.end) };
      }
      renderMemoryMap();
      renderTable();
    });
  });
}

// Collect ids of every node that has children (used for expand-all).
function collectExpandableIds(nodes, out) {
  for (const n of nodes) {
    if (n.children && n.children.length) {
      out.add(n.id);
      collectExpandableIds(n.children, out);
    }
  }
  return out;
}

// Collect ids of expandable nodes down to (and including) the given levels.
function collectIdsForLevels(nodes, levels, out) {
  for (const n of nodes) {
    if (n.children && n.children.length && levels.includes(n.level)) {
      out.add(n.id);
      collectIdsForLevels(n.children, levels, out);
    }
  }
  return out;
}

function expandAll() {
  state.expanded = collectExpandableIds(buildHierarchyTree(), new Set());
  renderMemoryMap();
}

function collapseAll() {
  state.expanded = new Set();
  renderMemoryMap();
}

// Default view: expand Device / Logical / Group so sections are visible,
// while symbols stay collapsed to keep the initial tree manageable.
function defaultExpansion() {
  return collectIdsForLevels(buildHierarchyTree(), ['Device', 'Logical', 'Group'], new Set());
}


function renderTable() {
  const tbody = $('entryTable').querySelector('tbody');
  const q = state.search.trim().toLowerCase();

  let rows = state.entries;
  if (state.hideDotStart) {
    rows = rows.filter((r) => !r.name.startsWith('.'));
  }
  if (state.kindFilter !== 'all') {
    rows = rows.filter((r) => r.kind === state.kindFilter);
  }
  if (state.selectedMemoryRegion !== null) {
    rows = rows.filter(r => {
      if (!r.address || r.size == null) return false;
      const symStart = r.address;
      const symEnd = r.address + r.size;
      const regStart = state.selectedMemoryRegion.start;
      const regEnd = state.selectedMemoryRegion.end;
      // Include if symbol overlaps with region
      return !(symEnd <= regStart || symStart >= regEnd);
    });
  }
  if (q) {
    rows = rows.filter((r) => r.name.toLowerCase().includes(q));
  }

  const s = state.sort;
  rows = [...rows].sort((a, b) => {
    if (s.key === 'name') return s.dir === 'asc' ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    if (s.key === 'kind') return s.dir === 'asc' ? a.kind.localeCompare(b.kind) : b.kind.localeCompare(a.kind);
    return s.dir === 'asc' ? a[s.key] - b[s.key] : b[s.key] - a[s.key];
  });

  tbody.innerHTML = rows.map((r) => `<tr>
    <td title="${r.name}">${r.name}</td>
    <td class="mono">${formatAddress(r.address)}</td>
    <td class="mono">${formatSize(r.size)}</td>
    <td>${r.kind}</td>
  </tr>`).join('') || '<tr><td colspan="4">No entries found.</td></tr>';

  const total = rows.reduce((acc, r) => acc + r.size, 0);
  const filterInfo = state.selectedMemoryRegion ? ` <span class="mono">${formatAddress(state.selectedMemoryRegion.start)}-${formatAddress(state.selectedMemoryRegion.end)}</span>` : '';
  $('entryTotals').innerHTML = `<span class="chip">Visible rows: <b class="mono">${rows.length}</b></span><span class="chip">Total size: <b class="mono">${formatSize(total)}</b></span>${state.selectedMemoryRegion ? `<span class="chip">Region: ${filterInfo}</span>` : ''}`;
  
  renderMemoryMap();
}

function syncSortHeaderStates() {
  document.querySelectorAll('th[data-table="entry"][data-sort]').forEach((th) => {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.sort !== state.sort.key) return;
    th.classList.add(state.sort.dir === 'asc' ? 'sort-asc' : 'sort-desc');
  });
}

function loadFromText(text, fileName) {
  state.mode = 'map';
  state.entries = parseMapFile(text);
  state.tree = parseMapHierarchy(text);
  state.logicalMemories = parseLogicalMemories(text);
  state.sections = state.tree.map((o) => ({ name: o.name, address: o.start, size: o.size, kind: o.kind }));
  state.selectedMemoryRegion = null;
  state.selectedNodeId = null;
  state.expanded = defaultExpansion();
  state.fileName = fileName;
  $('fileName').textContent = fileName;
  $('parseNote').textContent = `Mode: MAP, regions: ${state.logicalMemories.length || state.sections.length}, entries: ${state.entries.length}`;
  $('dashboard').classList.remove('hidden');
  renderTable();
}

function loadFromBinary(buffer, fileName) {
  state.mode = 'elf';
  state.entries = parseElfFile(buffer);
  state.sections = [];
  state.tree = [];
  state.logicalMemories = [];
  state.selectedMemoryRegion = null;
  state.selectedNodeId = null;
  state.expanded = new Set();
  state.fileName = fileName;
  $('fileName').textContent = fileName;
  $('parseNote').textContent = `Mode: ELF, entries: ${state.entries.length}`;
  $('dashboard').classList.remove('hidden');
  renderTable();
}

function handleFile(file) {
  if (!file) return;
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.json')) {
    const reader = new FileReader();
    reader.onload = () => applyRamConfig(String(reader.result || ''));
    reader.readAsText(file);
    return;
  }
  if (name.endsWith('.elf')) {
    const reader = new FileReader();
    reader.onload = () => loadFromBinary(reader.result, file.name);
    reader.readAsArrayBuffer(file);
    return;
  }
  const reader = new FileReader();
  reader.onload = () => loadFromText(String(reader.result || ''), file.name);
  reader.readAsText(file);
}

// Accepts a hex string ("0x..."), decimal string, or number.
function parseConfigNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^0x/i.test(trimmed) ? Number.parseInt(trimmed, 16) : Number.parseInt(trimmed, 10);
  }
  return NaN;
}

// Build a downloadable JSON template from the current physical RAM config.
function ramConfigJson() {
  return JSON.stringify({
    physicalRams: getPhysicalRamsConfig().map((r) => ({
      name: r.name,
      start: formatHex(r.start),
      size: formatHex(r.size),
    })),
  }, null, 2);
}

function downloadRamTemplate() {
  const blob = new Blob([ramConfigJson()], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'physical-memories.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function setRamEditorOpen(open) {
  const editor = $('ramEditor');
  if (!editor) return;
  if (open) {
    $('ramEditorText').value = ramConfigJson();
    editor.classList.remove('hidden');
  } else {
    editor.classList.add('hidden');
  }
}

function toggleRamEditor() {
  const editor = $('ramEditor');
  if (!editor) return;
  setRamEditorOpen(editor.classList.contains('hidden'));
}

// Parse an imported RAM config JSON and update the physical RAM banks.
function applyRamConfig(text) {
  const note = $('physPanelNote');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (note) note.textContent = 'Invalid JSON';
    return;
  }

  const list = Array.isArray(parsed) ? parsed : parsed && parsed.physicalRams;
  if (!Array.isArray(list)) {
    if (note) note.textContent = 'Expected a "physicalRams" array';
    return;
  }

  const rams = [];
  for (const item of list) {
    if (!item || typeof item.name !== 'string') continue;
    const start = parseConfigNumber(item.start);
    const size = parseConfigNumber(item.size);
    if (!Number.isFinite(start) || !Number.isFinite(size) || size <= 0) continue;
    rams.push({ name: item.name, start, size });
  }

  if (rams.length === 0) {
    if (note) note.textContent = 'No valid RAM banks found';
    return;
  }

  state.physicalRams = rams.sort((a, b) => a.start - b.start);
  if (note) note.textContent = `${rams.length} banks loaded`;
  renderMemoryMap();
  renderTable();
}

function bindEvents() {
  $('btnOpen').addEventListener('click', () => $('fileInput').click());
  
  // Handle header dropzone
  const headerDropzone = $('headerDropzone');
  headerDropzone.addEventListener('click', () => $('fileInput').click());

  $('fileInput').addEventListener('change', (event) => {
    handleFile(event.target.files && event.target.files[0]);
  });

  // Header dropzone drag events
  headerDropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    headerDropzone.classList.add('drag');
  });

  headerDropzone.addEventListener('dragleave', () => headerDropzone.classList.remove('drag'));

  headerDropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    headerDropzone.classList.remove('drag');
    handleFile(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
  });

  $('hexToggle').addEventListener('change', (event) => {
    state.showHexSize = !!event.target.checked;
    renderTable();
  });

  $('kbToggle').addEventListener('change', (event) => {
    state.showKB = !!event.target.checked;
    renderTable();
  });

  $('hideDotToggle').addEventListener('change', (event) => {
    state.hideDotStart = !!event.target.checked;
    renderTable();
  });

  $('kindFilter').addEventListener('change', (event) => {
    state.kindFilter = event.target.value || 'all';
    renderTable();
  });

  $('entrySearch').addEventListener('input', (event) => {
    state.search = event.target.value || '';
    renderTable();
  });

  document.querySelectorAll('th[data-table="entry"][data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      const dir = state.sort.key === key && state.sort.dir === 'desc' ? 'asc' : 'desc';
      state.sort = { key, dir };
      syncSortHeaderStates();
      renderTable();
    });
  });

  // Physical RAM config: download template, import, and drag-drop.
  $('btnRamTemplate')?.addEventListener('click', downloadRamTemplate);
  $('btnRamImport')?.addEventListener('click', () => $('ramConfigInput').click());
  $('ramConfigInput')?.addEventListener('change', (event) => {
    handleFile(event.target.files && event.target.files[0]);
    event.target.value = '';
  });

  // Hierarchy tree: expand / collapse all.
  $('btnExpandAll')?.addEventListener('click', expandAll);
  $('btnCollapseAll')?.addEventListener('click', collapseAll);

  // Inline config editor.
  $('btnRamEdit')?.addEventListener('click', toggleRamEditor);
  $('btnRamCancel')?.addEventListener('click', () => setRamEditorOpen(false));
  $('btnRamApply')?.addEventListener('click', () => {
    applyRamConfig($('ramEditorText').value);
    if (state.physicalRams) setRamEditorOpen(false);
  });

  // Header config dropzone (next to the .map drop).
  $('btnOpenRam')?.addEventListener('click', () => $('ramConfigInput').click());
  const ramDropzone = $('ramDropzone');
  if (ramDropzone) {
    ramDropzone.addEventListener('dragover', (event) => {
      event.preventDefault();
      ramDropzone.classList.add('drag');
    });
    ramDropzone.addEventListener('dragleave', () => ramDropzone.classList.remove('drag'));
    ramDropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      ramDropzone.classList.remove('drag');
      handleFile(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
    });
  }

  const physPanel = $('physPanel');
  if (physPanel) {
    physPanel.addEventListener('dragover', (event) => {
      event.preventDefault();
      physPanel.classList.add('drag');
    });
    physPanel.addEventListener('dragleave', () => physPanel.classList.remove('drag'));
    physPanel.addEventListener('drop', (event) => {
      event.preventDefault();
      physPanel.classList.remove('drag');
      handleFile(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
    });
  }

  // Panel resizer.
  const resizer = $('panelResizer');
  if (resizer) {
    let isResizing = false;
    resizer.addEventListener('mousedown', () => { isResizing = true; });
    document.addEventListener('mouseup', () => { isResizing = false; });
    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;
      const parent = resizer.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const newWidth = Math.max(200, Math.min(800, e.clientX - rect.left));
      if (physPanel) physPanel.style.flexBasis = newWidth + 'px';
    });
  }
}

bindEvents();
syncSortHeaderStates();

fetch('srr630_s3a1_iuc_gm17.map')
  .then((r) => (r.ok ? r.text() : Promise.reject(new Error('sample not found'))))
  .then((text) => loadFromText(text, 'srr630_s3a1_iuc_gm17.map'))
  .catch(() => {
    $('parseNote').textContent = 'Open a .map file to start.';
  });
