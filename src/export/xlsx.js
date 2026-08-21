'use strict';
/**
 * xlsx.js — a small OOXML workbook writer with native Excel charts.
 *
 * Written by hand rather than pulled from a chart library because the export
 * has to work with no network and no headless browser: the charts here are real
 * Excel chart objects (editable, re-scalable in Excel/LibreOffice), not images.
 *
 *   const wb = new Workbook();
 *   const s = wb.addSheet('Results');
 *   s.addRow(['Candidate', 'Votes'], { style: STYLE.HEADER });
 *   wb.addChart({ sheet: 'Charts', type: 'bar', title: 'President', ... });
 *   const buffer = await wb.toBuffer();
 */
const JSZip = require('jszip');

/** Cell style indexes — these line up with the <cellXfs> order in styles.xml. */
const STYLE = {
  DEFAULT: 0,
  HEADER: 1,
  TITLE: 2,
  BODY: 3,
  PERCENT: 4,
  DATETIME: 5,
  WINNER: 6,
  MUTED: 7,
  NUMBER: 8,
};

const BRAND = {
  blue: '1D4ED8',
  blueDark: '0B3D91',
  yellow: 'FFC629',
  slate: '64748B',
};

/** Rotating series colours for pie slices. */
const SLICE_COLORS = ['1D4ED8', 'FFC629', '3B82F6', 'F59E0B', '1E40AF', 'FCD34D', '60A5FA', 'B45309', '93C5FD', '78350F'];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // Strip control characters Excel refuses to open.
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** 0 -> A, 25 -> Z, 26 -> AA */
function colName(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function cellRef(col, row) {
  return `${colName(col)}${row}`;
}

/** JS epoch ms -> Excel serial date. */
function toSerial(ms) {
  return ms / 86400000 + 25569;
}

/** Sheet names: Excel forbids []:*?/\ and 31+ characters. */
function safeSheetName(name, taken) {
  let base = String(name || 'Sheet').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let candidate = base;
  let i = 2;
  while (taken.has(candidate.toLowerCase())) {
    const suffix = ` ${i++}`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

function quoteSheet(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

class Sheet {
  constructor(name) {
    this.name = name;
    this.rows = [];
    this.columns = [];
    this.freeze = null; // {row, col}
    this.merges = [];
    this.autoFilter = null;
    this.chartRels = []; // filled in by the workbook
  }

  setColumns(columns) {
    this.columns = columns;
    return this;
  }

  freezeRows(count, cols = 0) {
    this.freeze = { row: count, col: cols };
    return this;
  }

  /**
   * @param {Array} cells values or {v, s, t}
   * @param {{style?:number, height?:number}} options
   */
  addRow(cells, options = {}) {
    this.rows.push({ cells: cells || [], style: options.style, height: options.height });
    return this.rows.length; // 1-based row number
  }

  addBlank(count = 1) {
    for (let i = 0; i < count; i++) this.addRow([]);
    return this;
  }

  get rowCount() {
    return this.rows.length;
  }

  mergeRow(rowNumber, fromCol, toCol) {
    this.merges.push(`${cellRef(fromCol, rowNumber)}:${cellRef(toCol, rowNumber)}`);
    return this;
  }

  setAutoFilter(headerRow, colCount) {
    this.autoFilter = `${cellRef(0, headerRow)}:${cellRef(colCount - 1, Math.max(headerRow, this.rows.length))}`;
    return this;
  }

  toXml(drawingRelId) {
    const maxCols = this.rows.reduce((max, row) => Math.max(max, row.cells.length), 1);
    const dimension = `A1:${cellRef(Math.max(0, maxCols - 1), Math.max(1, this.rows.length))}`;

    let views = '<sheetViews><sheetView workbookViewId="0"';
    if (this.freeze) {
      views += '>';
      const pane = cellRef(this.freeze.col, this.freeze.row + 1);
      const split = [];
      if (this.freeze.col) split.push(`xSplit="${this.freeze.col}"`);
      if (this.freeze.row) split.push(`ySplit="${this.freeze.row}"`);
      views += `<pane ${split.join(' ')} topLeftCell="${pane}" activePane="bottomRight" state="frozen"/>`;
      views += '</sheetView></sheetViews>';
    } else {
      views += '/></sheetViews>';
    }

    let cols = '';
    if (this.columns.length) {
      cols = '<cols>';
      this.columns.forEach((col, i) => {
        cols += `<col min="${i + 1}" max="${i + 1}" width="${col.width || 14}" customWidth="1"${col.hidden ? ' hidden="1"' : ''}/>`;
      });
      cols += '</cols>';
    }

    let body = '<sheetData>';
    this.rows.forEach((row, rowIndex) => {
      const r = rowIndex + 1;
      const attrs = [`r="${r}"`];
      if (row.height) attrs.push(`ht="${row.height}" customHeight="1"`);
      body += `<row ${attrs.join(' ')}>`;
      row.cells.forEach((raw, colIndex) => {
        const cell = raw && typeof raw === 'object' && !(raw instanceof Date) ? raw : { v: raw };
        const value = cell.v;
        if (value === null || value === undefined || value === '') return;
        const style = cell.s != null ? cell.s : row.style != null ? row.style : STYLE.DEFAULT;
        const ref = cellRef(colIndex, r);
        const sAttr = style ? ` s="${style}"` : '';
        if (value instanceof Date) {
          body += `<c r="${ref}"${sAttr || ` s="${STYLE.DATETIME}"`}><v>${toSerial(value.getTime())}</v></c>`;
        } else if (typeof value === 'number' && Number.isFinite(value)) {
          body += `<c r="${ref}"${sAttr}><v>${value}</v></c>`;
        } else if (typeof value === 'boolean') {
          body += `<c r="${ref}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
        } else {
          body += `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
        }
      });
      body += '</row>';
    });
    body += '</sheetData>';

    const filter = this.autoFilter ? `<autoFilter ref="${this.autoFilter}"/>` : '';
    const merges = this.merges.length
      ? `<mergeCells count="${this.merges.length}">${this.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      : '';
    const drawing = drawingRelId ? `<drawing r:id="${drawingRelId}"/>` : '';

    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<dimension ref="${dimension}"/>` +
      views +
      '<sheetFormatPr defaultRowHeight="15"/>' +
      cols +
      body +
      filter +
      merges +
      '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
      drawing +
      '</worksheet>'
    );
  }
}

class Workbook {
  constructor() {
    this.sheets = [];
    this.taken = new Set();
    this.charts = [];
  }

  addSheet(name) {
    const sheet = new Sheet(safeSheetName(name, this.taken));
    this.sheets.push(sheet);
    return sheet;
  }

  getSheet(name) {
    return this.sheets.find((s) => s.name === name) || null;
  }

  /**
   * @param {object} spec
   * @param {string} spec.sheet          sheet the chart is drawn on
   * @param {'bar'|'pie'} spec.type
   * @param {string} spec.title
   * @param {{sheet:string, col:number, from:number, to:number, values:string[]}} spec.categories
   * @param {{sheet:string, col:number, from:number, to:number, values:number[], name:string}} spec.values
   * @param {{col:number, row:number, width:number, height:number}} spec.anchor  in cells
   */
  addChart(spec) {
    this.charts.push(spec);
    return this;
  }

  _chartXml(spec, index) {
    const catSheet = quoteSheet(spec.categories.sheet);
    const valSheet = quoteSheet(spec.values.sheet);
    const catRef = `${catSheet}!$${colName(spec.categories.col)}$${spec.categories.from}:$${colName(spec.categories.col)}$${spec.categories.to}`;
    const valRef = `${valSheet}!$${colName(spec.values.col)}$${spec.values.from}:$${colName(spec.values.col)}$${spec.values.to}`;

    const catCache =
      `<c:strRef><c:f>${esc(catRef)}</c:f><c:strCache><c:ptCount val="${spec.categories.values.length}"/>` +
      spec.categories.values.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('') +
      '</c:strCache></c:strRef>';

    const valCache =
      `<c:numRef><c:f>${esc(valRef)}</c:f><c:numCache><c:formatCode>General</c:formatCode>` +
      `<c:ptCount val="${spec.values.values.length}"/>` +
      spec.values.values.map((v, i) => `<c:pt idx="${i}"><c:v>${Number(v) || 0}</c:v></c:pt>`).join('') +
      '</c:numCache></c:numRef>';

    const seriesName = `<c:tx><c:v>${esc(spec.values.name || 'Votes')}</c:v></c:tx>`;
    const title =
      '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1300" b="1">' +
      `<a:solidFill><a:srgbClr val="${BRAND.blueDark}"/></a:solidFill></a:defRPr></a:pPr>` +
      `<a:r><a:rPr lang="en-US" sz="1300" b="1"><a:solidFill><a:srgbClr val="${BRAND.blueDark}"/></a:solidFill></a:rPr>` +
      `<a:t>${esc(spec.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>` +
      '<c:autoTitleDeleted val="0"/>';

    const dLbls =
      '<c:dLbls><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>' +
      '<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/>' +
      '<c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>';

    let plot;
    let legend;
    if (spec.type === 'pie') {
      const points = spec.categories.values
        .map(
          (_, i) =>
            `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${SLICE_COLORS[i % SLICE_COLORS.length]}"/></a:solidFill>` +
            '<a:ln w="19050"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>'
        )
        .join('');
      plot =
        '<c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
        seriesName +
        points +
        '<c:dLbls><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:showLegendKey val="0"/><c:showVal val="1"/>' +
        '<c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>' +
        `<c:cat>${catCache}</c:cat><c:val>${valCache}</c:val>` +
        '</c:ser><c:dLbls><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/>' +
        '<c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls><c:firstSliceAng val="0"/></c:pieChart>';
      legend = '<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>';
    } else {
      const axCat = 100000000 + index * 2;
      const axVal = axCat + 1;
      const barColor = spec.color || BRAND.blue;
      const highlight = Array.isArray(spec.highlight) ? spec.highlight : [];
      const points = highlight
        .map(
          (i) =>
            `<c:dPt><c:idx val="${i}"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/>` +
            `<c:spPr><a:solidFill><a:srgbClr val="${BRAND.yellow}"/></a:solidFill></c:spPr></c:dPt>`
        )
        .join('');
      plot =
        `<c:barChart><c:barDir val="${spec.horizontal ? 'bar' : 'col'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>` +
        '<c:ser><c:idx val="0"/><c:order val="0"/>' +
        seriesName +
        `<c:spPr><a:solidFill><a:srgbClr val="${barColor}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>` +
        points +
        dLbls +
        `<c:cat>${catCache}</c:cat><c:val>${valCache}</c:val></c:ser>` +
        '<c:gapWidth val="60"/>' +
        `<c:axId val="${axCat}"/><c:axId val="${axVal}"/></c:barChart>` +
        `<c:catAx><c:axId val="${axCat}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>` +
        `<c:axPos val="${spec.horizontal ? 'l' : 'b'}"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/>` +
        `<c:tickLblPos val="nextTo"/><c:crossAx val="${axVal}"/><c:crosses val="autoZero"/><c:auto val="1"/>` +
        '<c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>' +
        `<c:valAx><c:axId val="${axVal}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>` +
        `<c:axPos val="${spec.horizontal ? 'b' : 'l'}"/><c:majorGridlines><c:spPr><a:ln w="9525"><a:solidFill>` +
        '<a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>' +
        '<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/>' +
        `<c:tickLblPos val="nextTo"/><c:crossAx val="${axCat}"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
      legend = '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>';
    }

    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<c:roundedCorners val="0"/><c:chart>' +
      title +
      '<c:plotArea><c:layout/>' +
      plot +
      '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>' +
      legend +
      '<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>' +
      '<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr>' +
      '</c:chartSpace>'
    );
  }

  _drawingXml(chartsOnSheet) {
    let xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">';
    chartsOnSheet.forEach((entry, i) => {
      const a = entry.spec.anchor || { col: 0, row: 0, width: 9, height: 18 };
      xml +=
        '<xdr:twoCellAnchor>' +
        `<xdr:from><xdr:col>${a.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${a.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
        `<xdr:to><xdr:col>${a.col + a.width}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${a.row + a.height}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
        '<xdr:graphicFrame macro="">' +
        `<xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
        '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
        `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${entry.relId}"/>` +
        '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>';
    });
    return xml + '</xdr:wsDr>';
  }

  _stylesXml() {
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<numFmts count="2">' +
      '<numFmt numFmtId="164" formatCode="0.0%"/>' +
      '<numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/>' +
      '</numFmts>' +
      '<fonts count="5">' +
      '<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' +
      `<font><b/><sz val="16"/><color rgb="FF${BRAND.blueDark}"/><name val="Calibri"/><family val="2"/></font>` +
      '<font><b/><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/><family val="2"/></font>' +
      `<font><sz val="10"/><color rgb="FF${BRAND.slate}"/><name val="Calibri"/><family val="2"/></font>` +
      '</fonts>' +
      '<fills count="4">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      `<fill><patternFill patternType="solid"><fgColor rgb="FF${BRAND.blueDark}"/><bgColor indexed="64"/></patternFill></fill>` +
      `<fill><patternFill patternType="solid"><fgColor rgb="FF${BRAND.yellow}"/><bgColor indexed="64"/></patternFill></fill>` +
      '</fills>' +
      '<borders count="2">' +
      '<border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FFE2E8F0"/></bottom><diagonal/></border>' +
      '</borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="9">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
      '<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>' +
      '</cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'
    );
  }

  async toBuffer() {
    const zip = new JSZip();

    // Group charts by the sheet they are drawn on.
    const chartsBySheet = new Map();
    this.charts.forEach((spec, i) => {
      const list = chartsBySheet.get(spec.sheet) || [];
      list.push({ spec, index: i });
      chartsBySheet.set(spec.sheet, list);
    });

    // --- charts + drawings -------------------------------------------
    const drawings = []; // {sheetName, drawingIndex}
    let drawingCount = 0;
    let chartCount = 0;
    const sheetDrawingRel = new Map(); // sheetName -> rIdN used inside the sheet

    for (const [sheetName, list] of chartsBySheet) {
      if (!this.getSheet(sheetName)) continue;
      drawingCount += 1;
      const drawingIndex = drawingCount;
      const entries = [];
      let drawingRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
      list.forEach((item, i) => {
        chartCount += 1;
        const chartIndex = chartCount;
        const relId = `rId${i + 1}`;
        entries.push({ spec: item.spec, relId });
        zip.file(`xl/charts/chart${chartIndex}.xml`, this._chartXml(item.spec, item.index));
        drawingRels += `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartIndex}.xml"/>`;
      });
      drawingRels += '</Relationships>';
      zip.file(`xl/drawings/drawing${drawingIndex}.xml`, this._drawingXml(entries));
      zip.file(`xl/drawings/_rels/drawing${drawingIndex}.xml.rels`, drawingRels);
      drawings.push({ sheetName, drawingIndex });
      sheetDrawingRel.set(sheetName, 'rId1');
    }

    // --- worksheets ---------------------------------------------------
    this.sheets.forEach((sheet, i) => {
      const drawing = drawings.find((d) => d.sheetName === sheet.name);
      zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheet.toXml(drawing ? 'rId1' : null));
      if (drawing) {
        zip.file(
          `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawing.drawingIndex}.xml"/>` +
            '</Relationships>'
        );
      }
    });

    // --- workbook -----------------------------------------------------
    const sheetsXml = this.sheets.map((sheet, i) => `<sheet name="${esc(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<workbookPr/><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="20000" windowHeight="12000"/></bookViews>' +
        `<sheets>${sheetsXml}</sheets><calcPr calcId="171027" fullCalcOnLoad="1"/></workbook>`
    );

    let rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
    this.sheets.forEach((_, i) => {
      rels += `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`;
    });
    rels += `<Relationship Id="rId${this.sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
    rels += '</Relationships>';
    zip.file('xl/_rels/workbook.xml.rels', rels);
    zip.file('xl/styles.xml', this._stylesXml());

    zip.file(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>'
    );

    let types =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
    this.sheets.forEach((_, i) => {
      types += `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
    });
    for (let i = 1; i <= drawingCount; i++) {
      types += `<Override PartName="/xl/drawings/drawing${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`;
    }
    for (let i = 1; i <= chartCount; i++) {
      types += `<Override PartName="/xl/charts/chart${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`;
    }
    types += '</Types>';
    zip.file('[Content_Types].xml', types);

    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  }
}

module.exports = { Workbook, Sheet, STYLE, BRAND, colName, cellRef, safeSheetName };
