async function loadArtwork() {
  // Select once per visit so rotating the phone cannot discard a draft or restart a command.
  const phone = matchMedia('(max-width: 760px), (pointer: coarse) and (orientation: landscape) and (max-height: 540px)').matches
  const layout = phone ? 'mobile' : 'desktop'
  const head = document.getElementById(layout + '-head').content
  const body = document.getElementById(layout + '-body').content
  const entry = head.querySelector('script[type="module"]').getAttribute('src')
  document.title = head.querySelector('title').textContent
  document.head.append(...head.querySelectorAll('link, style, meta[name="theme-color"]'))

  // Leave the artwork's data scripts in place. Load its classic scripts in source order before React.
  const scripts = [...body.querySelectorAll('script[src]')]
  scripts.forEach(script => script.remove())
  document.body.append(body)
  await Promise.all(scripts.map(source => new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.async = false
    script.src = source.getAttribute('src')
    script.onload = resolve
    script.onerror = () => reject(new Error('Could not load artwork script: ' + script.src))
    document.body.append(script)
  })))
  // Resolve against the document, since this loader itself lives inside v21/.
  await import(new URL(entry, document.baseURI).href)
}
loadArtwork().catch(error => {
  window.dispatchEvent(new Event('prism:startup-failed'))
  console.error('PrismAgent startup failed', error)
})
