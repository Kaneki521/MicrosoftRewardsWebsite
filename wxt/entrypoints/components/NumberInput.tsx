import { useEffect, useState } from 'react';
import { parseSettingInput, type InputSetting } from '@/entrypoints/utils/settings';

interface NumberInputProps {
    id: string;
    label: string;
    kind: InputSetting;
    value: number;
    hint: string;
    unit: string;
    onChange: (value: number) => void;
    // While the stored value could not be read, the shown number is the default,
    // not the user's setting — an edit made then would never reach storage.
    disabled?: boolean;
}

// The box may be emptied while the user is typing. That draft is not a setting:
// only a whole number inside the range is written, and an invalid draft is
// replaced by the last saved value when the field loses focus.
function NumberInput({ id, label, kind, value, hint, unit, onChange, disabled }: NumberInputProps) {
    const [draft, setDraft] = useState(String(value));
    const [invalid, setInvalid] = useState(false);

    useEffect(() => {
        setDraft(String(value));
        setInvalid(false);
    }, [value]);

    function commit(raw: string): void {
        const next = parseSettingInput(kind, raw);
        if (next == null) {
            setDraft(String(value));
            setInvalid(false);
            return;
        }
        setInvalid(false);
        if (next !== value) onChange(next);
    }

    return (
        <div className="field">
            <label htmlFor={id}>{label}</label>
            <div className={`input-shell${invalid ? ' input-shell--invalid' : ''}`}>
                <input
                    type="text"
                    inputMode="numeric"
                    id={id}
                    disabled={disabled}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? `${id}-hint` : undefined}
                    value={draft}
                    onChange={(e) => {
                        const raw = e.target.value;
                        setDraft(raw);
                        const next = parseSettingInput(kind, raw);
                        // A blank box is a draft, not a valid setting: report it the
                        // same way as a decimal or an out-of-range value instead of
                        // staying silent until blur quietly restores the old number.
                        setInvalid(next == null);
                        if (next != null && next !== value) onChange(next);
                    }}
                    onBlur={() => commit(draft)}
                    onKeyDown={(event) => {
                        // Enter confirms the draft the way blur does, so an
                        // invalid one is replaced right away instead of sitting
                        // on the field. The Enter that confirms an IME
                        // composition is not that key: the draft is still
                        // unfinished composition text, and committing it would
                        // reset what the user is typing.
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) commit(draft);
                    }}
                />
                <span className="input-unit" aria-hidden="true">{unit}</span>
            </div>
            {invalid && <span id={`${id}-hint`} className="field-hint" role="status">{hint}</span>}
        </div>
    );
}

export default NumberInput;
