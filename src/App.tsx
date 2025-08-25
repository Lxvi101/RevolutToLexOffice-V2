import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ChangeEvent } from 'react'
import './App.css'

// Types reflecting the Revolut CSV columns
interface RevolutRow {
  'Date started (UTC)': string;
  'Date completed (UTC)': string;
  'ID': string;
  'Type': string;
  'State': string;
  'Description': string;
  'Reference': string;
  'Payer': string;
  'Card number': string;
  'Card label': string;
  'Card state': string;
  'Orig currency': string;
  'Orig amount': string;
  'Payment currency': string;
  'Amount': string;
  'Total amount': string;
  'Exchange rate': string;
  'Fee': string;
  'Fee currency': string;
  'Balance': string;
  'Account': string;
  'Beneficiary account number': string;
  'Beneficiary sort code or routing number': string;
  'Beneficiary IBAN': string;
  'Beneficiary BIC': string;
  'MCC': string;
  'Related transaction id': string;
  'Spend program': string;
  [key: string]: string; // allow unknown extra columns safely
}

// Types for Lexoffice output
interface LexofficeRow {
  'Buchungstag': string;
  'Valuta': string;
  'Auftraggeber/Zahlungsempfänger': string;
  'Empfänger/Zahlungspflichtiger': string;
  'Vorgang/Verwendungszweck': string;
  'Betrag': string;
  'Zusatzinfo (optional)': string;
}

// --- Conversion utilities (browser-friendly, adapted from provided script) ---

const formatDate = (dateString: string): string => {
  if (!dateString) return ''
  const isoDate = dateString.trim()
  // expect YYYY-MM-DD; fall back to empty string on unexpected input
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return ''
  const [year, month, day] = isoDate.split('-')
  return `${day}.${month}.${year}`
}

const getCounterParty = (row: RevolutRow): string => {
  if (row['Payer']) return row['Payer']

  if (row['Type'] === 'TRANSFER' && row['Description']?.startsWith('To ')) {
    const recipient = row['Description'].replace('To ', '').split(',')
    return recipient[0]?.trim() || 'Unbekannt'
  }

  if (row['Type'] === 'CARD_PAYMENT') {
    return row['Description'] || 'Unbekannt'
  }

  return row['Description'] || 'Unbekannt'
}

const parseCSVLine = (line: string): string[] => {
  const values: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      values.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  values.push(current.trim())

  return values.map((field) => {
    if (field.startsWith('"') && field.endsWith('"')) {
      return field.slice(1, -1).replace(/""/g, '"')
    }
    return field
  })
}

const normalizeNewlinesAndStripBom = (text: string): string => {
  // Remove BOM if present
  if (text.charCodeAt(0) === 0xfeff) {
    return text.slice(1).replace(/\r\n?/g, '\n')
  }
  return text.replace(/\r\n?/g, '\n')
}

const convertRevolutCsvToLexoffice = (csvText: string): { content: string; count: number } => {
  const normalized = normalizeNewlinesAndStripBom(csvText)
  const allLines = normalized.split('\n').filter((ln) => ln.trim() !== '')
  if (allLines.length <= 1) {
    return { content: '', count: 0 }
  }

  const header = parseCSVLine(allLines[0])
  const dataLines = allLines.slice(1)

  const rows: LexofficeRow[] = []

  for (const raw of dataLines) {
    const values = parseCSVLine(raw)
    const rowRecord: Record<string, string> = {}
    header.forEach((h, idx) => {
      // Keep exact case and trim spaces around header names
      rowRecord[h.trim()] = values[idx] ? values[idx].trim() : ''
    })

    const rev = rowRecord as unknown as RevolutRow

    if (rev['State'] !== 'COMPLETED') continue

    const counterParty = getCounterParty(rev)
    const amountNumber = Number.parseFloat(rev['Amount'])
    const amountFixed = Number.isFinite(amountNumber) ? amountNumber.toFixed(2) : '0.00'

    const completedDate = (rev['Date completed (UTC)'] || '').split(' ')[0] || ''
    const startedDate = (rev['Date started (UTC)'] || '').split(' ')[0] || ''

    const lex: LexofficeRow = {
      'Buchungstag': formatDate(completedDate),
      'Valuta': formatDate(startedDate),
      'Auftraggeber/Zahlungsempfänger': counterParty,
      'Empfänger/Zahlungspflichtiger': counterParty,
      'Vorgang/Verwendungszweck': rev['Description'] || rev['Reference'] || '',
      'Betrag': amountFixed,
      'Zusatzinfo (optional)': `Revolut ID: ${rev['ID'] || ''}`,
    }

    rows.push(lex)
  }

  const outputHeader = [
    'Buchungstag',
    'Valuta',
    'Auftraggeber/Zahlungsempfänger',
    'Empfänger/Zahlungspflichtiger',
    'Vorgang/Verwendungszweck',
    'Betrag',
    'Zusatzinfo (optional)',
  ]

  const content = [
    outputHeader.join(';'),
    ...rows.map((r) =>
      [
        r['Buchungstag'],
        r['Valuta'],
        `"${r['Auftraggeber/Zahlungsempfänger'].replace(/"/g, '""')}"`,
        `"${r['Empfänger/Zahlungspflichtiger'].replace(/"/g, '""')}"`,
        `"${r['Vorgang/Verwendungszweck'].replace(/"/g, '""')}"`,
        r['Betrag'].replace('.', ','),
        `"${r['Zusatzinfo (optional)'].replace(/"/g, '""')}"`,
      ].join(';')
    ),
  ].join('\n')

  return { content, count: rows.length }
}

// --- React UI ---

function App() {
  const [dragActive, setDragActive] = useState<boolean>(false)
  const [processing, setProcessing] = useState<boolean>(false)
  const [fileName, setFileName] = useState<string>('')
  const [error, setError] = useState<string>('')
  const [downloadUrl, setDownloadUrl] = useState<string>('')
  const [processedCount, setProcessedCount] = useState<number>(0)

  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // Clean up object URLs
  useEffect(() => {
    return () => {
      if (downloadUrl) URL.revokeObjectURL(downloadUrl)
    }
  }, [downloadUrl])

  const resetState = useCallback(() => {
    setProcessing(false)
    setFileName('')
    setError('')
    if (downloadUrl) URL.revokeObjectURL(downloadUrl)
    setDownloadUrl('')
    setProcessedCount(0)
  }, [downloadUrl])

  const onBrowseClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const handleFiles = useCallback(async (files: FileList | File[]) => {
    const first = files[0]
    if (!first) return
    resetState()
    setFileName(first.name)

    if (!first.name.toLowerCase().endsWith('.csv')) {
      setError('Bitte eine CSV-Datei hochladen.')
      return
    }

    try {
      setProcessing(true)
      const text = await first.text()
      const { content, count } = convertRevolutCsvToLexoffice(text)

      if (!content) {
        setError('Die CSV-Datei ist leer oder enthält keine abgeschlossenen Transaktionen.')
        setProcessing(false)
        return
      }

      const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      setDownloadUrl(url)
      setProcessedCount(count)
    } catch {
      setError('Fehler beim Verarbeiten der CSV-Datei.')
    } finally {
      setProcessing(false)
    }
  }, [resetState])

  const onDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void handleFiles(e.dataTransfer.files)
      e.dataTransfer.clearData()
    }
  }, [handleFiles])

  const onDrag = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.type === 'dragenter' || e.type === 'dragover') setDragActive(true)
    else if (e.type === 'dragleave') setDragActive(false)
  }, [])

  const onFileInputChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) void handleFiles(e.target.files)
  }, [handleFiles])

  const downloadName = useMemo(() => {
    if (!fileName) return 'lexoffice_import.csv'
    const base = fileName.replace(/\.csv$/i, '')
    return `${base}_lexoffice.csv`
  }, [fileName])

  return (
    <div className="container">
      <header className="header">
        <h1 className="title">Revolut → Lexoffice</h1>
        <p className="subtitle">CSV Konverter</p>
      </header>

      <div
        className={`dropzone ${dragActive ? 'active' : ''}`}
        onDragEnter={onDrag}
        onDragOver={onDrag}
        onDragLeave={onDrag}
        onDrop={onDrop}
        onClick={onBrowseClick}
        role="button"
        aria-label="Datei hier ablegen oder klicken, um auszuwählen"
        tabIndex={0}
      >
        <input
          ref={fileInputRef}
          className="fileInput"
          type="file"
          accept=".csv,text/csv"
          onChange={onFileInputChange}
          aria-hidden="true"
        />
        <div className="dropzoneContent">
          <div className="iconCircle" aria-hidden>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M12 16V4m0 0 4 4m-4-4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              <path d="M20 16.5v1A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5v-1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
          <div className="dropText">
            <span className="emphasis">CSV hierher ziehen</span> oder klicken
          </div>
          <div className="hint">Revolut Export (.csv)</div>
        </div>
      </div>

      {(fileName || processing || error || downloadUrl) && (
        <section className="resultSection">
          {fileName && (
            <div className="row"><span className="label">Datei:</span><span className="value">{fileName}</span></div>
          )}
          {processing && (
            <div className="row"><span className="label">Status:</span><span className="value">Wird verarbeitet…</span></div>
          )}
          {processedCount > 0 && !processing && (
            <div className="stats">
              <div className="statItem">
                <div className="statValue">{processedCount}</div>
                <div className="statLabel">Transaktionen</div>
              </div>
            </div>
          )}
          {error && (
            <div className="error" role="alert">{error}</div>
          )}
          {downloadUrl && !processing && !error && (
            <div className="actions">
              <a className="button primary" href={downloadUrl} download={downloadName}>CSV herunterladen</a>
              <button className="button ghost" onClick={resetState}>Zurücksetzen</button>
            </div>
          )}
        </section>
      )}

      <footer className="footer">
        <small>Konvertiert Revolut-CSV nach Lexoffice-Format. Daten bleiben im Browser.</small>
      </footer>
    </div>
  )
}

export default App
