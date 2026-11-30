/**
 * MCP tools: save_draft, send_draft
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import audit from '../safety/audit.js';

import {
  DRAFT_ATTACHMENT_LIMITS,
  formatSize,
  resolveAttachmentBuffers,
} from '../services/attachments.js';
import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import { attachmentInputSchema } from './send.tool.js';

export default function registerDraftTools(
  server: McpServer,
  imapService: ImapService,
  smtpService: SmtpService,
): void {
  // ---------------------------------------------------------------------------
  // save_draft
  // ---------------------------------------------------------------------------
  server.registerTool(
    'save_draft',
    {
      title: 'Save draft',
      description:
        'Save an email draft to the Drafts folder. Compose over time, then use send_draft to send it. Use list_emails with the Drafts mailbox to see saved drafts.',
      inputSchema: z.object({
        account: z.string().describe('Account name from list_accounts'),
        to: z
          .array(z.string().email())
          .default([])
          .describe('Recipient email addresses (can be empty for drafts)'),
        subject: z.string().describe('Email subject'),
        body: z.string().describe('Email body content'),
        cc: z.array(z.string().email()).optional().describe('CC recipients'),
        bcc: z.array(z.string().email()).optional().describe('BCC recipients'),
        html: z.boolean().default(false).describe('Send as HTML (default: plain text)'),
        in_reply_to: z.string().optional().describe('Message-ID for threading (from get_email)'),
        references: z
          .array(z.string())
          .optional()
          .describe(
            'Full References chain for threading (original references plus its Message-ID)',
          ),
        attachments: z
          .array(attachmentInputSchema)
          .optional()
          .describe(
            'Files to store in the draft: {content, filename, cid?, contentType?} with base64 bytes (the deployed server cannot see your disk), {path, ...} for a file on the server, or a bare path. Limits: 10 files, 25 MB each, 40 MB total. send_draft sends them along with the draft.',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({
      account,
      to,
      subject,
      body,
      cc,
      bcc,
      html,
      in_reply_to: inReplyTo,
      references,
      attachments,
    }) => {
      try {
        // Bytes for MIME composition: the service never does I/O on its own.
        const resolved = attachments?.length
          ? await resolveAttachmentBuffers(attachments, DRAFT_ATTACHMENT_LIMITS)
          : undefined;

        const result = await imapService.saveDraft(account, {
          to,
          subject,
          body,
          cc,
          bcc,
          html,
          inReplyTo,
          references,
          ...(resolved?.length ? { attachments: resolved } : {}),
        });

        await audit.log('save_draft', account, { to, subject }, 'ok');

        const report = resolved?.length
          ? `\n📎 Attachments (${resolved.length}): ${resolved
              .map((a) => `${a.filename} (${formatSize(a.content.length)})`)
              .join(', ')}`
          : '';

        return {
          content: [
            {
              type: 'text' as const,
              text: `📝 Draft saved (ID: ${result.id}, folder: ${result.mailbox}).${report}`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log('save_draft', account, { to, subject }, 'error', errMsg);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to save draft: ${errMsg}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // send_draft
  // ---------------------------------------------------------------------------
  server.registerTool(
    'send_draft',
    {
      title: 'Send draft',
      description:
        'Send an existing draft email and remove it from Drafts. The draft is fetched, sent via SMTP, then deleted. Use list_emails with the Drafts mailbox to find draft IDs.',
      inputSchema: z.object({
        account: z.string().describe('Account name from list_accounts'),
        id: z.number().int().describe('Draft email UID (from list_emails on Drafts mailbox)'),
        mailbox: z.string().optional().describe('Drafts folder path (auto-detected if omitted)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ account, id, mailbox }) => {
      try {
        const result = await smtpService.sendDraft(account, id, mailbox);

        await audit.log('send_draft', account, { id, mailbox }, 'ok');

        return {
          content: [
            {
              type: 'text' as const,
              text: `✅ Draft sent (Message-ID: ${result.messageId}). Draft removed from folder.`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log('send_draft', account, { id, mailbox }, 'error', errMsg);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to send draft: ${errMsg}`,
            },
          ],
        };
      }
    },
  );
}
