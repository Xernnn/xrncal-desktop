import React from 'react'
import { useTranslation } from 'react-i18next'
import { ALARM_CHOICES, ALARM_PLACES, DEFAULT_ALARM, type AlarmPlace, type EventAlarm } from '@shared/event-alarm'
import { CustomSelect } from '../components/ui'
import { alarmLabel } from '../lib/reminder-labels'

const NONE = 'none'

/** How long before the start the phone's clock app rings, and where: the phone, the watch or both. */
export const AlarmField: React.FC<{ alarm: EventAlarm | null; onChange: (next: EventAlarm | null) => void }> = ({
  alarm,
  onChange
}) => {
  const { t } = useTranslation()
  // A length set elsewhere stays in the list, so it is never lost.
  const lengths = [...new Set([...ALARM_CHOICES, ...(alarm ? [alarm.minutesBefore] : [])])].sort((a, b) => a - b)

  return (
    <div className="w-full" data-alarm={alarm ? `${alarm.minutesBefore}/${alarm.place}` : NONE}>
      <CustomSelect
        value={alarm ? String(alarm.minutesBefore) : NONE}
        onChange={(val) => onChange(val === NONE ? null : { ...(alarm ?? DEFAULT_ALARM), minutesBefore: Number(val) })}
        options={[
          { value: NONE, label: t('alarm.none') },
          ...lengths.map((m) => ({ value: String(m), label: alarmLabel(t, m) }))
        ]}
      />
      {alarm && (
        <CustomSelect
          value={alarm.place}
          onChange={(val) => onChange({ ...alarm, place: val as AlarmPlace })}
          options={ALARM_PLACES.map((place) => ({ value: place, label: t(`alarm.${place}`) }))}
        />
      )}
    </div>
  )
}

export default AlarmField
