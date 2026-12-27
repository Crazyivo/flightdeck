// Shared by the local draft preview and the server's user-prompt hook. Match
// direct requests only: a false positive can start work on a metered model.
const commands = [
  /^(?:включи(?:ть|те)?|включай|вруби|запусти(?:ть|те)?|подключи(?:ть|те)?|активируй|используй(?:те)?|использовать|задействуй|задействовать|примени|запускай|подключай) (?:(?:мне|нам|тут|здесь|сейчас|плагин|режим) ){0,2}(?:swarm|сварм)(?:$|[ :])/,
  /^(?:swarm|сварм) (?:включи|включай|запусти|подключи|используй|задействуй)(?:$|[ :])/,
  /^(?:давай|сделай|работай|выполни) (?:через|с) (?:swarm|сварм(?:ом)?)(?:$|[ :])/,
  /^(?:выложись|выложитесь|выложить?ся|выложимся|выкладывайся|выкладывайтесь|работай|поработай|сработай|постарайся|давай) (?:прям |прямо )?(?:по максимуму|на (?:весь )?максимум)(?:$|[ :])/,
  /^(?:я хочу|хочу|нужно|надо),? что ?бы ты (?:(?:включил|использовал|подключил|запустил|задействовал) (?:swarm|сварм)|выложился (?:по максимуму|на максимум))(?:$|[ :])/,
  /^(?:(?:use|enable|start|activate|turn on) (?:the )?swarm|turn swarm on|go all out|give it your all)(?:$|[ :])/,
]
const intro = /^(?:(?:привет|пожалуйста|плиз|давай|тогда|теперь|сейчас|сразу|тут|здесь|для этого|в этом чате|ты|можешь|можете|(?:я )?прошу|мне|нужно|надо|хочу|please|can you|could you) ){0,5}/
const refusal = [
  /(?:^|[\s,;.!?])без (?:режима )?(?:swarm|сварм|агентов|субагентов|команды|делегирования|максимум|maximum|accelerator|ускорителя|плагинов)/,
  /(?:^|[\s,;.!?])не (?:делегир|меняй режим|переключай|выкладывай|надо|нужно|хочу|(?:включ|запуск|использ|подключ|задейств|активир)\S*(?:$|[,.!;]| (?:(?:пока|никаких|других|дополнительных|режим|плагин) ){0,2}(?:swarm|сварм|accelerator|maximum|максимум|агент|субагент|команд)))/,
  /(?:в одиночку|сам один|без (?:запуска |использования )?(?:других |дополнительных )?(?:агент|субагент|swarm|сварм)|\bwork alone\b)/,
  /(?:swarm|сварм|maximum|максимум) не (?:нуж|включ|использ|запуска)|(?:оставь|выбери|включи) (?:режим )?(?:fast|balanced)|(?:выключи|отключи) (?:swarm|сварм|accelerator)/,
  /\b(?:(?:no|without|avoid|skip) (?:using )?(?:swarm|agents|subagents|delegation|plugins|maximum)|do not |don['’]t |never )/,
]

/** @param {string} input */
export function requestsTeam(input) {
  if (typeof input !== 'string' || !input || !/swarm|сварм|максимум|go all out|give it your all/i.test(input)) return false
  if (/^[!/<{\[]/.test(input.trim()) || /<(?:conversation-checkpoint|background-result|system-update)\b/i.test(input)) return false
  const text = input.toLowerCase().replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' … ')
    .replace(/^(?:[ \t]*>| {4}|\t).*$/gm, ' ').replace(/`[^`]*(?:`|$)|«[^»]*(?:»|$)|„[^“]*(?:“|$)|“[^”]*(?:”|$)|"[^"]*(?:"|$)|'[^']+'|‘[^’]*’/g, ' … ')
    .replace(/[\t \u00a0]+/g, ' ').replace(/,? пожалуйста,? /g, ' ').trim()
  if (refusal.some(rule => rule.test(text))) return false
  if (/^(?:как |что |зачем |почему |если |объясни|расскажи|приведи пример|переведи|напиши фразу|how |what |why |if |explain |translate )/.test(text)) return false
  if (/(?:пример|команда|цитата|фраза|example|quote|phrase): *[\r\n]/.test(text)) return false
  if (/\bdocker swarm\b|\bswarm (?:init|join|leave|service|cluster|mode|intelligence)\b/.test(text)) return false
  for (const sentence of text.split(/[!;\r\n]|\.(?=\s|$)/)) {
    if (sentence.includes('?') && !/^(?:(?:ты )?може(?:шь|те)|can you|could you) /.test(sentence.trim())) continue
    if (/ (?:если (?:будет )?(?:нужно|надо|понадобится|потребуется)|if (?:needed|necessary))/.test(sentence)) continue
    for (const part of sentence.split(/, *(?! ?что ?бы )| (?:и|and) /)) {
      const plain = part.trim().replace(/\?$/, '')
      if (/(^| )(?:если|когда|пример|фраза|команда|написать|сказать|попросил|вместо|ли|if|example|phrase)(?:[ :]|$)/.test(plain)) break
      const request = plain.replace(intro, '')
      if (commands.some(rule => rule.test(plain) || rule.test(request))) return true
    }
  }
  return false
}
