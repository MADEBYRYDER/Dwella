import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { isPlausibleEmail } from '../../src/auth/emailSignIn';
import { canTransferProperty } from '../../src/core/account';
import { isISODate, today } from '../../src/core/dates';
import { buildHomeRecordReport, renderReportText } from '../../src/core/engine/transfer';
import { formatMoney } from '../../src/core/money';
import { HouseholdError, offerTransfer } from '../../src/households/remote';
import { useSharedHome, useSharingEnabled } from '../../src/households/useSharedHome';
import { getSupabase } from '../../src/supabase/client';
import { usePlan } from '../../src/state/plan';
import {
  useHomeRecord,
  useOwnership,
  usePermissions,
  useRelationship,
  useStore,
} from '../../src/state/store';
import {
  Badge,
  Body,
  BodyStrong,
  Button,
  Card,
  Chip,
  Divider,
  EmptyState,
  Field,
  Tertiary,
  Heading,
  Small,
  Notice,
  Row,
  Screen,
  SectionTitle,
  Title,
} from '../../src/ui/components';
import { useDialog } from '../../src/ui/dialog';
import { shareText } from '../../src/ui/platform';
import { PlusGate } from '../../src/ui/plus';
import { fonts, spacing, type, useTheme } from '../../src/ui/theme';

/**
 * The Home Record.
 *
 * Two audiences, one document. The owner's copy has everything, including what
 * each job cost. The transfer copy is what a buyer, an agent, or an inspector sees:
 * the equipment, the documented work, the warranties they can actually claim
 * against — and nothing about the seller's money, notes, or claims.
 *
 * The "What is not included" section is deliberately part of the buyer's document
 * rather than hidden. A record that quietly omits things is less trustworthy than
 * one that says what it omitted and why.
 */
export default function HomeRecordScreen() {
  const theme = useTheme();
  const router = useRouter();
  const record = useHomeRecord();
  const { can } = usePlan();
  const { confirm, alert } = useDialog();
  const { can: mayDo } = usePermissions();
  const ownership = useOwnership();
  const transferProperty = useStore((s) => s.transferProperty);
  const [transferring, setTransferring] = useState(false);
  const [buyerName, setBuyerName] = useState('');
  const [saleDate, setSaleDate] = useState(today());
  /*
   * Signed in through Supabase, a transfer is an offer to the buyer's email:
   * nothing changes until they accept with the code, and then they receive
   * this same home, public id and all. Otherwise it is the device-only
   * transfer below, as before.
   */
  const sharing = useSharingEnabled();
  const shared = useSharedHome(sharing ? record?.home.id : undefined);
  const [buyerEmail, setBuyerEmail] = useState('');
  const [offer, setOffer] = useState<{ email: string; code: string } | undefined>();
  const [busy, setBusy] = useState(false);

  const sendOffer = async () => {
    if (!record || busy) return;
    setBusy(true);
    try {
      const email = buyerEmail.trim().toLowerCase();
      const { code } = await offerTransfer(getSupabase(), record.home.id, email, saleDate);
      setOffer({ email, code });
      setTransferring(false);
      await shared.refresh();
    } catch (err) {
      void alert('Could not start the transfer', err instanceof HouseholdError ? err.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  };
  /*
   * Permission and standing are both required. A renter or a letting agent who
   * created this record administers it — and must never be offered the button
   * that hands the building to somebody else.
   */
  const relationship = useRelationship();
  const canTransfer = canTransferProperty(mayDo, relationship);
  const [forTransfer, setForTransfer] = useState(false);
  const [includeCosts, setIncludeCosts] = useState(false);

  const report = useMemo(
    () =>
      record
        ? buildHomeRecordReport(record, {
            forTransfer,
            includeCosts: forTransfer ? includeCosts : true,
            asOf: today(),
          })
        : undefined,
    [record, forTransfer, includeCosts],
  );

  if (!record || !report) {
    return <Screen><Small>Set up your home first.</Small></Screen>;
  }

  /*
   * Which sections the free plan sees. Chosen by what a section is *for*: the
   * property and its equipment are the record itself, while the year-by-year
   * history and the document index are the depth that makes it a transferable
   * dossier.
   */
  const PLUS_ONLY_SECTIONS = ['Documented work', 'Capital improvements', 'Attached documents'];
  const visibleSections = can('export_complete')
    ? report.sections
    : report.sections.filter((s) => !PLUS_ONLY_SECTIONS.includes(s.heading));
  const hiddenSections = can('export_complete')
    ? []
    : report.sections.filter((s) => PLUS_ONLY_SECTIONS.includes(s.heading));

  if (record.components.length === 0 && record.events.length === 0) {
    return (
      <Screen>
        <Title>Home Record</Title>
        <EmptyState
          icon="ribbon-outline"
          title="Nothing to show yet"
          body="Once there is equipment and work in your record, this becomes a document you can hand to a buyer, an agent, or an inspector."
          action={<Button label="Scan My Home" icon="camera-outline" onPress={() => router.push('/scan')} />}
        />
      </Screen>
    );
  }

  const share = async () => {
    // Share exactly what is on screen. Rendering the full report here while the
    // screen shows a summary would make the difference between the tiers a
    // cosmetic one, and a paywall that is only cosmetic is a lie either way.
    const outcome = await shareText({
      title: report.title,
      message: renderReportText({ ...report, sections: visibleSections }),
    });

    // A record that cannot leave the app is not a record. Desktop browsers have
    // no share sheet, so the clipboard is the path that works there, and saying
    // so is better than a silent success.
    if (outcome.ok && outcome.via === 'clipboard') {
      void alert('Copied', 'The record is on your clipboard — paste it into an email, a document, or a message.');
    } else if (!outcome.ok) {
      void alert(
        'Could not share',
        'This browser will not let the app share or copy. Opening Dwella in its own tab, rather than embedded in another page, usually fixes it.',
      );
    }
  };

  return (
    <Screen>
      <View style={{ gap: spacing.xs }}>
        <Title>{report.title}</Title>
        <Small>{report.subtitle}</Small>
      </View>

      <Card>
        <SectionTitle title="Who is this for?" />
        <Row gap={spacing.sm} wrap>
          <Chip label="Me" selected={!forTransfer} onPress={() => setForTransfer(false)} />
          <Chip label="A buyer or agent" selected={forTransfer} onPress={() => setForTransfer(true)} />
        </Row>
        {forTransfer ? (
          <>
            <Notice icon="shield-checkmark-outline">
              Private entries, your notes, your service requests, and what you paid are all removed.
              The equipment, the documented work, and the warranties a new owner can claim against
              all stay.
            </Notice>
            <Row justify="space-between">
              <View style={{ flex: 1 }}>
                <BodyStrong>Include what you paid</BodyStrong>
                <Tertiary>Off by default. Buyers inherit the work, not your invoices.</Tertiary>
              </View>
              <Chip label={includeCosts ? 'Included' : 'Excluded'} selected={includeCosts} onPress={() => setIncludeCosts(!includeCosts)} />
            </Row>
          </>
        ) : (
          <Tertiary>Your full record, including costs and private notes.</Tertiary>
        )}
      </Card>

      {report.documentedInvestmentCents !== undefined && report.documentedInvestmentCents > 0 ? (
        <Card>
          <Tertiary>DOCUMENTED INVESTMENT</Tertiary>
          <Title>{formatMoney(report.documentedInvestmentCents)}</Title>
          <Small>Total of every entry in your record that has a recorded amount.</Small>
        </Card>
      ) : null}

      {/*
        The summary is free: it is the owner's own record and they can always
        read it, share it, and hand it to a buyer. Dwella+ adds the sections a
        summary leaves out — the per-item service history and the document
        index — which is what turns a printout into a document an inspector or
        an agent can actually work from.
      */}
      {visibleSections.map((section) => (
        <Card key={section.heading}>
          <Heading>{section.heading}</Heading>
          <Divider />
          <View style={{ gap: spacing.xs }}>
            {section.lines.map((line, index) => {
              const indented = line.startsWith('    ');
              const isYear = /^\d{4}$/.test(line.trim());
              if (isYear) {
                return (
                  <BodyStrong key={index} style={{ marginTop: spacing.sm }}>
                    {line.trim()}
                  </BodyStrong>
                );
              }
              return (
                <Body
                  key={index}
                  style={{
                    paddingLeft: indented ? spacing.md : 0,
                    color: indented ? theme.textSecondary : theme.text,
                  }}
                >
                  {line.trim()}
                </Body>
              );
            })}
          </View>
        </Card>
      ))}

      {!can('export_complete') && hiddenSections.length > 0 ? (
        <PlusGate
          icon="document-text-outline"
          title="The complete record"
          promise={`Your summary covers the property and its equipment. Dwella+ adds ${hiddenSections
            .map((s) => s.heading.toLowerCase())
            .join(' and ')} — the per-item detail a buyer, an agent, or an inspector actually asks for.`}
        />
      ) : null}

      <Button
        label={can('export_complete') ? 'Share the complete record' : 'Share this summary'}
        icon="share-outline"
        onPress={() => void share()}
        full
      />

      <Card>
        <Heading>When the house sells</Heading>
        <Small>
          Nothing is copied between accounts. This property — {record.home.publicId} — stays the same
          record it has always been; what changes is who can reach it. Your ownership period closes,
          the buyer's opens, and everything marked transferable is already there waiting for them.
        </Small>
        <Row gap={spacing.xs} wrap>
          <Badge label="equipment transfers" fg={theme.sage} bg={theme.sageSoft} />
          <Badge label="work history transfers" fg={theme.sage} bg={theme.sageSoft} />
          <Badge label="warranties transfer" fg={theme.sage} bg={theme.sageSoft} />
          <Badge label="your costs do not" fg={theme.textSecondary} bg={theme.surfaceSunken} />
          <Badge label="your notes do not" fg={theme.textSecondary} bg={theme.surfaceSunken} />
        </Row>

        {/* Ownership so far, so the seller can see what the buyer will inherit. */}
        {ownership.length > 0 ? (
          <>
            <Divider />
            <Tertiary>OWNERSHIP</Tertiary>
            {ownership.map((period) => (
              <Row key={period.id} justify="space-between" gap={spacing.md}>
                <Small style={{ flex: 1 }}>{period.ownerLabel}</Small>
                <Tertiary>
                  {period.startedOn.slice(0, 4)}–{period.endedOn?.slice(0, 4) ?? ''}
                </Tertiary>
              </Row>
            ))}
          </>
        ) : null}

        {offer ? (
          <>
            <Divider />
            <BodyStrong>Transfer offered to {offer.email}</BodyStrong>
            <Small>
              Give the buyer this code. They sign in to Dwella with {offer.email}, choose "Join a home
              that already exists", and enter it. Until they do, nothing changes and the home stays
              yours. Offering again replaces this code.
            </Small>
            <Text selectable style={[type.title, { color: theme.text, letterSpacing: 2, fontFamily: fonts.sans[700] }]}>
              {offer.code}
            </Text>
            <Tertiary>It works once, only for that address, and expires in 30 days.</Tertiary>
          </>
        ) : null}

        {canTransfer && sharing ? (
          transferring ? (
            <>
              <Divider />
              <Field
                label="The buyer's email"
                value={buyerEmail}
                onChangeText={setBuyerEmail}
                placeholder="buyer@example.com"
                keyboardType="email-address"
                autoCapitalize="none"
                hint="Only someone signed in with this address can accept."
              />
              <Field label="Date of sale" value={saleDate} onChangeText={setSaleDate} placeholder="YYYY-MM-DD" />
              <Notice icon="information-circle-outline">
                When the buyer accepts, your ownership period closes on this date, theirs opens, and you
                and your household lose access. Your costs, notes and private entries stay with you.
              </Notice>
              <Button
                label="Offer the transfer"
                disabled={!isPlausibleEmail(buyerEmail) || !isISODate(saleDate)}
                loading={busy}
                onPress={() => void sendOffer()}
              />
              <Button label="Cancel" variant="ghost" onPress={() => setTransferring(false)} />
            </>
          ) : (
            <Button
              label={offer ? 'Offer it again' : 'Transfer this home record'}
              icon="swap-horizontal-outline"
              variant="secondary"
              onPress={() => setTransferring(true)}
            />
          )
        ) : canTransfer ? (
          transferring ? (
            <>
              <Divider />
              <Field
                label="Who is taking it on"
                value={buyerName}
                onChangeText={setBuyerName}
                placeholder="The buyer's name"
                hint="Recorded on the ownership history the next owner inherits."
              />
              <Field
                label="Date of sale"
                value={saleDate}
                onChangeText={setSaleDate}
                placeholder="YYYY-MM-DD"
              />
              <Notice tone="attention" icon="warning-outline">
                This ends your access to {record.home.nickname} on this device. The property record
                itself is not deleted — it survives the sale, which is the point — but until account
                sync exists there is no way to hand it to the buyer's phone, so on this build the
                record leaves with the property. Export and share it first.
              </Notice>
              <Button
                label="Complete the transfer"
                tone={theme.red}
                disabled={buyerName.trim().length === 0 || !isISODate(saleDate)}
                onPress={() =>
                  void confirm({
                    title: `Transfer ${record.home.nickname}?`,
                    message:
                      'Your ownership period closes and the buyer\u2019s opens. You lose access to this home on this device.',
                    confirmLabel: 'Transfer',
                    cancelLabel: 'Not yet',
                    destructive: true,
                  }).then((ok) => {
                    if (!ok) return;
                    transferProperty({ toName: buyerName.trim(), on: saleDate });
                    router.replace('/homes');
                  })
                }
              />
              <Button label="Cancel" variant="ghost" onPress={() => setTransferring(false)} />
            </>
          ) : (
            <Button
              label="Transfer this home record"
              icon="swap-horizontal-outline"
              variant="secondary"
              onPress={() => setTransferring(true)}
            />
          )
        ) : (
          <Tertiary>
            {relationship && relationship !== 'owner'
              ? 'Transferring a property is the owner\u2019s to do. You can keep the record, but not hand the building on.'
              : 'Only an owner can transfer this property.'}
          </Tertiary>
        )}
      </Card>
    </Screen>
  );
}
