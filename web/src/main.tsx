import { createRoot } from 'react-dom/client'
import { App } from './App'
import { createRemoteClient } from './api/remote'
import { localClient } from './api/local'
import './tokens.css'
import './styles.css'
import './v2/v2.css'
import './pdf.css'
import './v2/labReading.css'

createRoot(document.getElementById('root')!).render(<App api={import.meta.env.VITE_DATA==='remote' ? createRemoteClient() : localClient} />)
