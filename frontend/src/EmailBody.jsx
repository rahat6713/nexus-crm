import React from 'react'
import { splitEmailReply } from '../../shared/emailReply.mjs'

export function EmailBody({ body, separateQuotes = true }) {
  const { reply, quoted } = separateQuotes ? splitEmailReply(body) : { reply: body, quoted: '' }
  return <>
    {reply && <pre className="quotation-email-preview">{reply}</pre>}
    {quoted && <details><summary>Show quoted message</summary><pre className="quotation-email-preview">{quoted}</pre></details>}
  </>
}
