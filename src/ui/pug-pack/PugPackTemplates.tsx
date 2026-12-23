import { ChevronRight } from 'lucide-react';
import type { Project } from '../../shared/types';
import { PugPixelSprite } from './PugPixelAvatars';
import { getPugPackTemplates, type PugPackTemplate } from './pug-pack-templates';

/** The ready-made teams, one per row; choosing one fills the composer and never sends by itself. */
export function PugPackTemplatePicker({
  projectScope,
  onPickTemplate,
  disabled,
}: {
  projectScope?: Project['scope'];
  onPickTemplate: (template: PugPackTemplate) => void;
  disabled?: boolean;
}) {
  return (
    <section className="pack-templates" aria-label="狗群模式模板">
      <h3>组一支新的</h3>
      <p>选好后会先填进输入框，补上你的需求再发送。</p>
      <ul>
        {getPugPackTemplates(projectScope).map((template) => (
          <li key={template.id}>
            <button
              type="button"
              className="pack-template"
              disabled={disabled}
              onClick={() => onPickTemplate(template)}
            >
              <span className="pack-template-text">
                <strong>{template.title}</strong>
                <span>{template.subtitle}</span>
              </span>
              <span className="pack-template-pugs" aria-hidden="true">
                {template.archetypes.map((archetype) => (
                  <PugPixelSprite key={archetype} archetype={archetype} scale={2} />
                ))}
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
