use serde::{Deserialize, Deserializer};

use super::IllustrationCapability;

/// Missing and present-null are deliberately different at version negotiation.
#[derive(Debug, Clone, Default)]
pub(crate) enum IllustrationCapabilityField {
    #[default]
    Absent,
    Present(Option<IllustrationCapability>),
}

impl<'de> Deserialize<'de> for IllustrationCapabilityField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Option::<IllustrationCapability>::deserialize(deserializer).map(Self::Present)
    }
}

impl IllustrationCapabilityField {
    pub(crate) fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }

    pub(crate) fn as_ref(&self) -> Option<&IllustrationCapability> {
        match self {
            Self::Absent => None,
            Self::Present(value) => value.as_ref(),
        }
    }
}

// No serde(default) is applied to required nullable snapshot fields. A present
// null decodes to None; a missing field must be refused by the derived decoder.
pub(super) fn required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}
