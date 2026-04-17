const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('@anthropic-ai/sdk');
const OpenAI = require('openai');
const twilio = require('twilio');
const axios = require('axios');
const { File } = require('buffer');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

const XML_HEADER = { 'Content-Type': 'text/xml' };

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const params = new URLSearchParams(event.body || '');
  const callSid = params.get('CallSid');
  const to = params.get('To');
  const from = params.get('From');
  const recordingUrl = params.get('RecordingUrl');
  const recordingSid = params.get('RecordingSid');

  // Phase 1: incoming call → return TwiML to record voicemail
  if (!recordingUrl) {
    const { data: customer } = await supabase
      .from('textboss_customers')
      .select('*')
      .eq('twilio_phone', to)
      .eq('active', true)
      .maybeSingle();

    const greeting = customer?.greeting_message
      || 'Thanks for calling. Please leave a message after the tone and we will get back to you shortly.';

    if (customer && callSid) {
      await supabase.from('textboss_calls').insert({
        customer_id: customer.id,
        twilio_call_sid: callSid,
        caller_phone: from,
        status: 'recording'
      });
    }

    const siteUrl = process.env.SITE_URL || 'https://textboss-app.netlify.app';
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${greeting}</Say>
  <Record
    action="${siteUrl}/.netlify/functions/voice"
    recordingStatusCallback="${siteUrl}/.netlify/functions/voice"
    maxLength="120"
    playBeep="true"
    trim="trim-silence"
  />
  <Say voice="Polly.Joanna">We did not receive a recording. Goodbye.</Say>
</Response>`;

    return { statusCode: 200, headers: XML_HEADER, body: twiml };
  }

  // Phase 2: recording complete → transcribe → analyze → SMS
  const startTime = Date.now();

  try {
    const { data: callRecord } = await supabase
      .from('textboss_calls')
      .select('*, textboss_customers(*)')
      .eq('twilio_call_sid', callSid)
      .maybeSingle();

    if (!callRecord) {
      console.error('No call record for SID:', callSid);
      return { statusCode: 200, headers: XML_HEADER, body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' };
    }

    const customer = callRecord.textboss_customers;

    await supabase.from('textboss_calls')
      .update({ twilio_recording_sid: recordingSid, twilio_recording_url: recordingUrl, status: 'transcribing' })
      .eq('id', callRecord.id);

    const transcript = await transcribeRecording(recordingUrl);
    const analysis = await analyzeVoicemail(transcript, customer.business_name);

    await supabase.from('textboss_calls')
      .update({ transcript, ai_summary: analysis.summary, ai_urgency: analysis.urgency, ai_action_items: analysis.actionItems, status: 'analyzed' })
      .eq('id', callRecord.id);

    const urgencyEmoji = { urgent: '🚨', high: '🔴', medium: '🟡', low: '🟢' }[analysis.urgency] || '📞';
    const smsBody = [
      `${urgencyEmoji} New voicemail from ${callRecord.caller_phone || 'Unknown'}`,
      '',
      analysis.summary,
      analysis.actionItems.length ? `\nAction: ${analysis.actionItems[0]}` : ''
    ].join('\n').trim().substring(0, 1600);

    const sms = await twilioClient.messages.create({
      body: smsBody,
      to: customer.owner_phone,
      from: to
    });

    const processingMs = Date.now() - startTime;

    await supabase.from('textboss_calls')
      .update({ status: 'sms_sent', sms_sent_at: new Date().toISOString(), sms_message_sid: sms.sid, processing_ms: processingMs })
      .eq('id', callRecord.id);

    console.log(`✓ ${customer.business_name} | ${processingMs}ms | ${analysis.urgency}`);
  } catch (err) {
    console.error('Processing error:', err.message);
    if (callSid) {
      await supabase.from('textboss_calls')
        .update({ status: 'failed' })
        .eq('twilio_call_sid', callSid);
    }
  }

  return { statusCode: 200, headers: XML_HEADER, body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' };
};

async function transcribeRecording(recordingUrl) {
  const audioUrl = recordingUrl.endsWith('.mp3') ? recordingUrl : `${recordingUrl}.mp3`;

  const resp = await axios.get(audioUrl, {
    responseType: 'arraybuffer',
    auth: { username: process.env.TWILIO_ACCOUNT_SID, password: process.env.TWILIO_AUTH_TOKEN }
  });

  const blob = new Blob([resp.data], { type: 'audio/mpeg' });
  const file = new File([blob], 'voicemail.mp3', { type: 'audio/mpeg' });

  const result = await openai.audio.transcriptions.create({ file, model: 'whisper-1', language: 'en' });
  return result.text;
}

async function analyzeVoicemail(transcript, businessName) {
  if (!transcript?.trim() || transcript.trim().length < 5) {
    return { summary: 'Empty or inaudible voicemail.', urgency: 'low', actionItems: [] };
  }

  const response = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 200,
    messages: [{
      role: 'user',
      content: `Analyze this voicemail for ${businessName}. Respond ONLY with valid JSON, no other text.

Transcript: "${transcript}"

{"summary":"one sentence what caller wants","urgency":"low|medium|high|urgent","actionItems":["one specific action"]}

Urgency: urgent=emergency/injury, high=wants to book/buy today, medium=general inquiry, low=browsing.`
    }]
  });

  try {
    return JSON.parse(response.content[0].text);
  } catch {
    return { summary: transcript.substring(0, 150), urgency: 'medium', actionItems: ['Review voicemail and call back'] };
  }
}
