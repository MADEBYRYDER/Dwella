import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import {
  CODE_LENGTH,
  EmailSignInError,
  guessDisplayName,
  isPlausibleEmail,
  loadSignedInAccount,
  normaliseEmail,
  readCodeInput,
  requestEmailCode,
  verifyEmailCode,
} from '../../src/auth/emailSignIn';
import { newId } from '../../src/state/ids';
import { useSetupDraft } from '../../src/state/setupDraft';
import { useStore } from '../../src/state/store';
import {
  Body,
  Button,
  Field,
  Notice,
  Row,
  Screen,
  Small,
  Tertiary,
  Title,
  Touchable,
} from '../../src/ui/components';
import { getSupabase, isSupabaseConfigured } from '../../src/supabase/client';
import { fonts, radius, spacing, tabular, type, useTheme } from '../../src/ui/theme';

/**
 * Email sign-in, without a password.
 *
 * Two steps and no more: the address, then the code. Nothing else is collected
 * here — a display name would be one more field between somebody and the thing
 * they downloaded the app for, and the app can ask for it later, once, from
 * someone who has a reason to answer.
 *
 * The code comes from Supabase Auth (src/auth/emailSignIn.ts). While the
 * project still uses Supabase's built-in mailer, the email carries a link
 * instead of a code, and the code field takes that link pasted.
 *
 * When Supabase is not configured the code step does not appear at all.
 * Showing a code field and accepting anything, or generating a code the app
 * itself invented and calling it "sent", would teach people that the code means
 * nothing. The screen says the account is being kept on the device and moves on.
 */
export default function EmailSignIn() {
  const theme = useTheme();
  const router = useRouter();
  // `then=claim`: signing in on the way to redeeming a code, so go back there.
  const { then } = useLocalSearchParams<{ then?: string }>();
  const signIn = useStore((s) => s.signIn);
  const draft = useSetupDraft();

  const hasServer = isSupabaseConfigured();
  const [email, setEmail] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const codeInput = useRef<TextInput>(null);

  const emailValid = isPlausibleEmail(email);
  const entered = readCodeInput(code);

  const land = (displayName: string, accountId: string, address: string) => {
    signIn({
      id: accountId,
      displayName,
      email: address,
      createdAt: new Date().toISOString(),
    });
    /*
     * Back to wherever setup was. Somebody who checked their address first —
     * which is everybody arriving through the front door — has already picked
     * the building and been told Dwella covers it, and asking for it again
     * after they made the account reads as the app having lost their answer.
     * Somebody signing in cold still needs to give one.
     */
    if (then === 'claim') {
      router.replace('/claim');
      return;
    }
    router.replace(draft.address ? '/setup/relationship' : '/setup/address');
  };

  const submitEmail = async () => {
    if (!emailValid || busy) return;
    setError(undefined);
    const address = normaliseEmail(email);

    if (!hasServer) {
      land(guessDisplayName(address), newId('acct'), address);
      return;
    }

    setBusy(true);
    try {
      await requestEmailCode(getSupabase(), address);
      setStep('code');
      setTimeout(() => codeInput.current?.focus(), 250);
    } catch (err) {
      setError(err instanceof EmailSignInError ? err.message : 'Could not send a code.');
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async () => {
    if (entered.kind === 'incomplete' || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const client = getSupabase();
      await verifyEmailCode(client, email, code);
      const account = await loadSignedInAccount(client);
      land(account.displayName, account.id, account.email ?? normaliseEmail(email));
    } catch (err) {
      setError(err instanceof EmailSignInError ? err.message : 'That code did not work.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  if (step === 'code') {
    return (
      <Screen gap={spacing.lg}>
        <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
          <Title>Check your email</Title>
          <Body>
            We sent a {CODE_LENGTH}-digit code to{' '}
            <Text style={{ fontFamily: fonts.sans[600] }}>{email.trim()}</Text>.
          </Body>
        </View>

        {/*
          One field, not six boxes. Six boxes look precise and then fight the
          keyboard, autofill and paste on every platform; a single field takes a
          pasted code from the notification and is read out sensibly.
        */}
        <TextInput
          ref={codeInput}
          value={code}
          onChangeText={(next) =>
            // Digits only, unless a sign-in link was pasted (built-in mailer, see above).
            setCode(/^\s*https?:/i.test(next) ? next.trim() : next.replace(/\D/g, '').slice(0, CODE_LENGTH))
          }
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          autoFocus
          accessibilityLabel="Verification code"
          placeholder="000000"
          placeholderTextColor={theme.textTertiary}
          style={[
            {
              backgroundColor: theme.surfaceSunken,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: error ? theme.red : theme.border,
              paddingVertical: spacing.lg,
              textAlign: 'center',
              // A pasted link is long; a code is six large digits.
              fontSize: entered.kind === 'link' ? 13 : 30,
              letterSpacing: entered.kind === 'link' ? 0 : 10,
              color: theme.text,
              fontFamily: fonts.sans[700],
            },
            tabular,
          ]}
        />

        {error ? <Notice tone="attention" icon="alert-circle-outline">{error}</Notice> : null}
        <Tertiary>Got a sign-in link instead of a code? Copy the link and paste it here.</Tertiary>

        <Button
          label="Continue"
          onPress={() => void submitCode()}
          disabled={entered.kind === 'incomplete'}
          loading={busy}
          full
        />

        <Row justify="center" gap={5}>
          <Small>Did not arrive?</Small>
          <Touchable onPress={() => void submitEmail()} scaleTo={0.98}>
            <Text style={[type.smallStrong, { color: theme.blue }]}>Send another</Text>
          </Touchable>
        </Row>

        <Button
          label="Use a different email"
          variant="ghost"
          onPress={() => {
            setStep('email');
            setCode('');
            setError(undefined);
          }}
        />
      </Screen>
    );
  }

  return (
    <Screen gap={spacing.lg}>
      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <Title>What's your email?</Title>
        <Small>
          {hasServer
            ? 'We will send a code. No password to choose, and none to forget in three years.'
            : 'Used to name your account on this device.'}
        </Small>
      </View>

      <Field
        label="Email"
        value={email}
        onChangeText={setEmail}
        placeholder="you@example.com"
        keyboardType="email-address"
        autoCapitalize="none"
      />

      {error ? <Notice tone="attention" icon="alert-circle-outline">{error}</Notice> : null}

      {!hasServer ? (
        <Notice icon="phone-portrait-outline">
          Accounts are not set up on this build, so your account is created on this device
          and no code is sent. Everything else works exactly the same — the record, the scan, the
          schedule are all local anyway.
        </Notice>
      ) : null}

      <Button
        label="Continue"
        onPress={() => void submitEmail()}
        disabled={!emailValid}
        loading={busy}
        full
      />
    </Screen>
  );
}
