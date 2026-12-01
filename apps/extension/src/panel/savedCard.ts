export interface SavedEvidence {
  identity: string;
  values: string[];
}

function compact(value: string): string {
  return value.normalize('NFKC').replace(/[\s年月日/.,，、:：\-]/g, '').toLowerCase();
}

/** 保存后只认同一张卡上的身份与写入证据；不以全页文本或退出编辑态代替核验。 */
export function verifySavedCard(cardTexts: readonly string[], evidence: SavedEvidence): boolean {
  if (!evidence.values.length) return false;
  const identity = compact(evidence.identity);
  const values = evidence.values.map(compact).filter(Boolean);
  return values.length === evidence.values.length && cardTexts.some((card) => {
    const text = compact(card);
    return (!identity || text.includes(identity)) && values.every((value) => text.includes(value));
  });
}
