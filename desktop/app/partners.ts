export type PartnerId = 'buddy' | 'barista' | 'teacher';

export type PartnerProfile = { id: PartnerId; name: string; description: string; avatar: string };

export const partners: readonly PartnerProfile[] = [
  { id: 'buddy', name: 'Buddy', description: 'Поддерживает разговор', avatar: '/brand/bear.webp' },
  { id: 'barista', name: 'Бариста', description: 'Принимает заказ в кофейне', avatar: '/partners/barista.svg' },
  { id: 'teacher', name: 'Преподаватель', description: 'Помогает отработать фразу', avatar: '/partners/teacher.svg' },
];

export function partnerById(id: PartnerId | undefined): PartnerProfile {
  return partners.find((partner) => partner.id === id) ?? partners[0];
}
