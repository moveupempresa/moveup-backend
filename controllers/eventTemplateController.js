const EventTemplate = require('../models/EventTemplate');

const createTemplate = async (req, res) => {
  const { name, title } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ message: 'El nombre de la plantilla es obligatorio' });
  }
  if (!title || !title.trim()) {
    return res.status(400).json({ message: 'El título es obligatorio' });
  }

  try {
    const template = await EventTemplate.create({
      ...req.body,
      ownerUserId: req.userId,
    });
    return res.status(201).json({ template });
  } catch (err) {
    if (err.name === 'ValidationError') {
      const message = Object.values(err.errors).map((e) => e.message).join(', ');
      return res.status(400).json({ message });
    }
    console.error(err);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

const getMyTemplates = async (req, res) => {
  const templates = await EventTemplate.find({ ownerUserId: req.userId }).sort({ createdAt: -1 });
  return res.json({ templates });
};

const deleteTemplate = async (req, res) => {
  const { templateId } = req.params;

  const template = await EventTemplate.findById(templateId);
  if (!template) return res.status(404).json({ message: 'Plantilla no encontrada' });
  if (template.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  await template.deleteOne();
  return res.json({ message: 'Plantilla eliminada' });
};

module.exports = {
  createTemplate,
  getMyTemplates,
  deleteTemplate,
};
