import { Document, Page, View, Text, Image, StyleSheet, renderToBuffer, type DocumentProps } from "@react-pdf/renderer";
import React from "react";
import fs from "fs";
import path from "path";
import QRCode from "qrcode";

/**
 * Bin QR labels (docs/inventory-CONTEXT.md D10). Each label: the QR (opens
 * /stock/<bin code> on any phone camera), bin code big, product name + SKU,
 * shelf location. Two layouts:
 *   sheet  — A4, 8 per page on Avery L7165 (99.1 × 67.7 mm, 2 × 4)
 *   single — one 100 × 70 mm label per page for a roll label printer
 */
export type LabelLayout = "sheet" | "single";

export interface BinLabel {
  bin_code: string;
  name: string;
  sku: string | null;
  location: string | null;
}

const LOGO_PATH = path.join(process.cwd(), "public", "centrefit-logo-blue.png");
const LOGO: Buffer | null = (() => {
  try { return fs.readFileSync(LOGO_PATH); } catch { return null; }
})();

const mm = (v: number) => (v * 72) / 25.4;

// Avery L7165: top margin 13.1 mm, left 4.65 mm, 2 columns with 2.5 mm gutter, 4 rows, no vertical gap.
const SHEET = { labelW: 99.1, labelH: 67.7, top: 13.1, left: 4.65, gutter: 2.5, cols: 2, rows: 4 };

export async function renderBinLabelsPdf(labels: BinLabel[], opts: { baseUrl: string; layout: LabelLayout }): Promise<Buffer> {
  const qrs = await Promise.all(
    labels.map((l) =>
      QRCode.toDataURL(`${opts.baseUrl.replace(/\/$/, "")}/stock/${encodeURIComponent(l.bin_code)}`, {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 600,
        color: { dark: "#0f172a", light: "#ffffff" },
      }),
    ),
  );

  const s = StyleSheet.create({
    label: { flexDirection: "row", alignItems: "center", padding: mm(4), fontFamily: "Helvetica", color: "#0f172a" },
    qr: { width: mm(46), height: mm(46) },
    text: { flex: 1, marginLeft: mm(4), justifyContent: "center" },
    code: { fontSize: 26, fontFamily: "Helvetica-Bold", letterSpacing: 1 },
    name: { fontSize: 10.5, marginTop: mm(1.5), lineHeight: 1.25 },
    sku: { fontSize: 8.5, color: "#475569", marginTop: mm(1), fontFamily: "Courier" },
    loc: { fontSize: 8.5, color: "#475569", marginTop: mm(0.5) },
    foot: { position: "absolute", right: mm(4), bottom: mm(3), width: mm(50), flexDirection: "row", justifyContent: "flex-end", alignItems: "center" },
    footText: { fontSize: 6.5, color: "#94a3b8", marginLeft: 4 },
  });

  const Label = ({ l, qr, w, h }: { l: BinLabel; qr: string; w: number; h: number }) => (
    <View style={[s.label, { width: mm(w), height: mm(h) }]} wrap={false}>
      {/* eslint-disable-next-line jsx-a11y/alt-text */}
      <Image src={qr} style={s.qr} />
      <View style={s.text}>
        <Text style={s.code}>{l.bin_code}</Text>
        <Text style={s.name}>{l.name.length > 70 ? `${l.name.slice(0, 68)}…` : l.name}</Text>
        {l.sku && <Text style={s.sku}>{l.sku}</Text>}
        {l.location && <Text style={s.loc}>{l.location}</Text>}
      </View>
      <View style={s.foot}>
        {/* eslint-disable-next-line jsx-a11y/alt-text */}
        {LOGO && <Image src={{ data: LOGO, format: "png" }} style={{ height: 8, width: 21, objectFit: "contain" }} />}
        <Text style={s.footText}>scan to take / return</Text>
      </View>
    </View>
  );

  let doc: React.ReactElement<DocumentProps>;
  if (opts.layout === "single") {
    doc = (
      <Document title="Bin labels">
        {labels.map((l, i) => (
          <Page key={l.bin_code} size={[mm(100), mm(70)]} style={{ padding: 0 }}>
            <Label l={l} qr={qrs[i]} w={100} h={69.5} />
          </Page>
        ))}
      </Document>
    );
  } else {
    const perPage = SHEET.cols * SHEET.rows;
    const pages: BinLabel[][] = [];
    for (let i = 0; i < labels.length; i += perPage) pages.push(labels.slice(i, i + perPage));
    doc = (
      <Document title="Bin labels">
        {pages.map((chunk, p) => (
          <Page key={p} size="A4" style={{ paddingTop: mm(SHEET.top), paddingLeft: mm(SHEET.left) }}>
            {Array.from({ length: Math.ceil(chunk.length / SHEET.cols) }, (_, r) => (
              <View key={r} style={{ flexDirection: "row", height: mm(SHEET.labelH) }} wrap={false}>
                {chunk.slice(r * SHEET.cols, r * SHEET.cols + SHEET.cols).map((l, c) => (
                  <View key={l.bin_code} style={{ marginRight: c === 0 ? mm(SHEET.gutter) : 0 }}>
                    <Label l={l} qr={qrs[p * perPage + r * SHEET.cols + c]} w={SHEET.labelW} h={SHEET.labelH} />
                  </View>
                ))}
              </View>
            ))}
          </Page>
        ))}
      </Document>
    );
  }
  return await renderToBuffer(doc);
}
