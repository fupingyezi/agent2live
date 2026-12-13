import { createRoot } from 'react-dom/client'
import '@agent2live/ui-kit/styles.css'
import '../shared/harness.css'
import { PetApp } from './PetApp'

createRoot(document.getElementById('root')!).render(<PetApp />)
