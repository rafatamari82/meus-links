// Versículo do dia no Resumo. Texto da Bíblia Livre (BLIVRE), tradução de Diego Santos, Mario Sérgio e
// Marco Teles (fev. 2018), sob a licença Creative Commons Atribuição 4.0 — https://ebible.org/porbr2018
// O crédito aparece junto do versículo, como a licença pede.
export const VERSE_CREDIT = "Bíblia Livre (BLIVRE) · CC BY 4.0";
export const VERSE_CREDIT_URL = "https://ebible.org/porbr2018/copr.htm";

export const VERSES = [
  ["Provérbios 3:5-6", "Confia no SENHOR com todo o teu coração, e não te apoies no teu próprio entendimento. Reconhece-o em todos os teus caminhos, e ele endireitará as tuas veredas."],
  ["Josué 1:9", "Olha que te mando que te esforces e sejas valente: não temas nem desmaies, porque o SENHOR teu Deus será contigo onde quer que fores."],
  ["Provérbios 16:3", "Confia tuas obras ao SENHOR, e teus pensamentos serão firmados."],
  ["Lucas 1:37", "Pois, para Deus, nenhuma palavra será impossível."],
  ["Provérbios 10:4", "Aquele que trabalha com mão preguiçosa empobrece; mas a mão de quem trabalha com empenho enriquece."],
  ["Provérbios 21:5", "Os planos de quem trabalha com empenho somente levam à abundância; mas os de todo apressado somente à pobreza."],
  ["Provérbios 24:16", "Porque o justo cai sete vezes, e se levanta; mas os perversos tropeçam no mal."],
  ["Provérbios 22:29", "Viste um homem habilidoso em sua obra? Perante a face dos reis ele será posto; ele não será posto diante de pessoas sem honra."],
  ["Provérbios 12:24", "A mão dos que trabalham com empenho dominará, e os preguiçosos se tornarão escravos."],
  ["Provérbios 14:23", "Em todo trabalho cansativo há proveito, mas o falar dos lábios só leva à pobreza."],
  ["Provérbios 13:11", "A riqueza ganha sem esforço será perdida; mas aquele que a obtém pelas próprias mãos terá cada vez mais."],
  ["Provérbios 10:22", "É a bênção do SENHOR que enriquece; e ele não lhe acrescenta dores."],
  ["Josué 1:8", "O livro desta lei nunca se apartará de tua boca: antes de dia e de noite meditarás nele, para que guardes e faças conforme tudo o que nele está escrito: porque então farás prosperar teu caminho, e tudo te sairá bem."],
  ["Provérbios 16:9", "O coração do homem planeja seu caminho, mas é o SENHOR que dirige seus passos."],
  ["Provérbios 21:31", "O cavalo é preparado para o dia da batalha, mas a vitória vem do SENHOR."],
  ["Provérbios 4:18", "Mas o caminho dos justos é como a luz brilhante, que vai, e ilumina até o dia ficar claro por completo."],
  ["Provérbios 4:23", "Acima de tudo o que se deve guardar, guarda o teu coração; porque dele procedem as fontes da vida."],
  ["2 Coríntios 1:20", "Porque todas as promessas nele são “sim”, e nele se diga Amém, para glória de Deus por meio de nós."],
  ["Isaías 1:19", "Se quiserdes e ouvirdes, comereis o que é bom da terra."],
  ["Deuteronômio 1:11", "O SENHOR Deus de vossos pais acrescente sobre vós como sois mil vezes, e vos abençoe, como vos prometeu!"],
  ["Provérbios 3:9-10", "Honra ao SENHOR com teus bens, e com a primeira parte de toda a tua renda. E teus celeiros se encherão de fartura, e tuas prensas de uvas transbordarão de vinho novo."],
  ["Provérbios 1:5", "O sábio ouvirá, e crescerá em conhecimento; o bom entendedor obterá sábios conselhos."],
  ["Provérbios 12:11", "Aquele que lavra sua terra se saciará de pão; mas o que segue coisas inúteis tem falta de juízo."],
  ["Lucas 1:45", "E bem-aventurada é a que creu, pois as coisas que da parte do Senhor lhe foram ditas se cumprirão."],
  ["João 1:5", "E a luz brilha nas trevas; e as trevas não a compreenderam."],
  ["João 1:16", "E todos nós recebemos também de sua plenitude, e graça sobre graça."],
  ["Marcos 1:35", "E levantando-se de madrugada, estando ainda escuro, saiu, foi a um lugar deserto, e ali orava."],
  ["1 Coríntios 1:9", "Fiel é Deus, por quem fostes chamados para a comunhão do seu Filho Jesus Cristo, nosso Senhor."],
  ["Romanos 1:17", "Pois no Evangelho se revela a justiça de Deus de fé em fé; como está escrito: O justo viverá pela fé."],
  ["Josué 1:5", "Ninguém poderá resistir a ti em todos os dias de tua vida: como eu fui com Moisés, serei contigo; não te deixarei, nem te desampararei."],
  ["Provérbios 1:33", "Porém aquele que me ouvir habitará em segurança, e estará tranquilo do temor do mal."],
  ["Josué 1:7", "Somente te esforces, e sejas muito valente, para cuidar de fazer conforme toda a lei que meu servo Moisés te mandou: não te apartes dela nem à direita nem à esquerda, para que sejas próspero em todas as coisas que empreenderes."],
  ["Habacuque 1:5", "Vede entre as nações, e prestai atenção, e espantai-vos, espantai-vos; porque uma obra será feita em vossos dias, que quando for contada, não acreditareis."],
  ["Isaías 1:17", "Aprendei a fazer o bem; procurai o que é justo; ajudai ao oprimido; fazei justiça ao órfão; defendei a causa da viúva."],
];

/** The verse for a day in São Paulo ("2026-12-02"): changes at midnight, goes round the whole list before repeating. */
export function verseOfDay(day) {
  const n = Math.floor(Date.parse(`${day}T00:00:00Z`) / 864e5);
  const [ref, text] = VERSES[((n % VERSES.length) + VERSES.length) % VERSES.length];
  return { ref, text };
}
