package com.threadestimator;

import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.function.Consumer;

import org.apache.poi.openxml4j.exceptions.OpenXML4JException;
import org.apache.poi.openxml4j.opc.OPCPackage;
import org.apache.poi.openxml4j.opc.PackageAccess;
import org.apache.poi.ss.util.CellReference;
import org.apache.poi.util.XMLHelper;
import org.apache.poi.xssf.eventusermodel.XSSFReader;
import org.apache.poi.xssf.model.SharedStrings;
import org.xml.sax.Attributes;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.XMLReader;
import org.xml.sax.helpers.DefaultHandler;

/** Receives one worksheet row at a time from the XLSX event reader. */
final class XlsxRows extends DefaultHandler {
    private final SharedStrings sharedStrings;
    private final Consumer<Map<Integer, Object>> rowConsumer;
    private final StringBuilder value = new StringBuilder();
    private Map<Integer, Object> row;
    private int column;
    private String type;
    private boolean inCell;
    private boolean inPhoneticText;
    private boolean capturing;

    private XlsxRows(SharedStrings sharedStrings, Consumer<Map<Integer, Object>> rowConsumer) {
        this.sharedStrings = sharedStrings;
        this.rowConsumer = rowConsumer;
    }

    static void readFirstSheet(String path, Consumer<Map<Integer, Object>> rowConsumer) throws IOException {
        // Open by path so POI can stream ZIP entries rather than buffering an input stream.
        try (OPCPackage pkg = OPCPackage.open(path, PackageAccess.READ)) {
            XSSFReader reader = new XSSFReader(pkg);
            reader.setUseReadOnlySharedStringsTable(true);
            Iterator<InputStream> sheets = reader.getSheetsData();
            if (!sheets.hasNext()) return;
            try (InputStream sheet = sheets.next()) {
                XMLReader parser = XMLHelper.newXMLReader();
                parser.setContentHandler(new XlsxRows(reader.getSharedStringsTable(), rowConsumer));
                parser.parse(new InputSource(sheet));
            }
        } catch (OpenXML4JException | org.apache.poi.openxml4j.exceptions.InvalidOperationException
                | SAXException | javax.xml.parsers.ParserConfigurationException e) {
            throw new IOException("Unable to read XLSX file: " + path, e);
        }
    }

    @Override
    public void startElement(String uri, String name, String qName, Attributes attributes) {
        switch (name) {
            case "row":
                row = new HashMap<>();
                column = -1;
                break;
            case "c":
                if (row == null) break;
                String reference = attributes.getValue("r");
                column = reference == null ? column + 1 : new CellReference(reference).getCol();
                type = attributes.getValue("t");
                value.setLength(0);
                inCell = true;
                break;
            case "rPh":
                inPhoneticText = true;
                break;
            case "v":
                // Both literal and formula cells store their result here; never read <f>.
                capturing = inCell;
                break;
            case "t":
                capturing = inCell && "inlineStr".equals(type) && !inPhoneticText;
                break;
            default:
                break;
        }
    }

    @Override
    public void characters(char[] ch, int start, int length) {
        if (capturing) value.append(ch, start, length);
    }

    @Override
    public void endElement(String uri, String name, String qName) {
        switch (name) {
            case "v":
            case "t":
                capturing = false;
                break;
            case "rPh":
                inPhoneticText = false;
                break;
            case "c":
                if (inCell) row.put(column, cellValue());
                inCell = false;
                break;
            case "row":
                rowConsumer.accept(row);
                row = null;
                break;
            default:
                break;
        }
    }

    private Object cellValue() {
        String text = value.toString();
        if (text.isEmpty()) return "";
        if (type == null || "n".equals(type)) return Double.valueOf(text);
        if ("s".equals(type)) return sharedStrings.getItemAt(Integer.parseInt(text)).getString();
        if ("str".equals(type) || "inlineStr".equals(type)) return text;
        return "";
    }
}
