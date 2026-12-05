import { z } from 'zod';

/** Order is the tie-break when overlapping detections have the same action: earlier is stricter. */
export const privacyCategories = [
  'credential',
  'government-id',
  'payment-card',
  'bank-account',
  'email',
  'phone',
  'local-path',
  'postal-address',
  'person-name',
] as const;
export type PrivacyCategory = (typeof privacyCategories)[number];

export const privacyActions = ['mask', 'ask', 'allow'] as const;
export type PrivacyAction = (typeof privacyActions)[number];

/** Always masked: no stored setting or caller can let these leave the computer. */
export const strictPrivacyCategories = ['credential', 'payment-card', 'government-id'] as const;
export type StrictPrivacyCategory = (typeof strictPrivacyCategories)[number];
export const isStrictPrivacyCategory = (category: PrivacyCategory): category is StrictPrivacyCategory =>
  (strictPrivacyCategories as readonly string[]).includes(category);

export type PrivacyPolicy = Record<StrictPrivacyCategory, 'mask'> &
  Record<Exclude<PrivacyCategory, StrictPrivacyCategory>, PrivacyAction>;

export const defaultPrivacyPolicy: PrivacyPolicy = Object.freeze({
  credential: 'mask',
  'government-id': 'mask',
  'payment-card': 'mask',
  'bank-account': 'mask',
  email: 'mask',
  phone: 'mask',
  'local-path': 'mask',
  'postal-address': 'mask',
  'person-name': 'mask',
});

export const privacyCategoryLabels: Record<PrivacyCategory, string> = {
  credential: '密钥和凭据',
  'government-id': '证件号码',
  'payment-card': '银行卡号',
  'bank-account': '银行账号',
  email: '邮箱地址',
  phone: '电话号码',
  'local-path': '含用户名的本地路径',
  'postal-address': '邮寄地址',
  'person-name': '人名',
};

const action = z.enum(privacyActions);
/** Stored form: only overrides. Strict categories accept nothing but "mask". */
export const privacyPolicySchema = z
  .object({
    credential: z.literal('mask'),
    'government-id': z.literal('mask'),
    'payment-card': z.literal('mask'),
    'bank-account': action,
    email: action,
    phone: action,
    'local-path': action,
    'postal-address': action,
    'person-name': action,
  })
  .partial()
  .strict();
export type StoredPrivacyPolicy = z.infer<typeof privacyPolicySchema>;

/** Any stored or caller-supplied value becomes a full policy; unknown or invalid entries fall back to mask. */
export function normalizePrivacyPolicy(value: unknown): PrivacyPolicy {
  const policy: Record<string, PrivacyAction> = { ...defaultPrivacyPolicy };
  if (value && typeof value === 'object' && !Array.isArray(value))
    for (const category of privacyCategories) {
      const entry = (value as Record<string, unknown>)[category];
      if (!isStrictPrivacyCategory(category) && action.safeParse(entry).success)
        policy[category] = entry as PrivacyAction;
    }
  return policy as PrivacyPolicy;
}
