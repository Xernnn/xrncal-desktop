import React from 'react'
import ReactDOM from 'react-dom/client'
// The font (MiSans) is bundled with the stylesheet rather than fetched: the app
// makes no requests that are not to a calendar provider (or the update check),
// and works offline.
import './styles/index.css'
import './i18n'
import ErrorBoundary from './components/ErrorBoundary'

const isMini = window.location.hash === '#mini' || window.location.search.includes('mode=mini')

// Two windows, one page: each loads its own half. Awaited here rather than
// through Suspense, which would hold the first picture back.
const Root = (await (isMini ? import('./mini/MiniApp') : import('./App'))).default

const rootElement = document.getElementById('root')

if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <ErrorBoundary>
        <Root />
      </ErrorBoundary>
    </React.StrictMode>
  )
}
