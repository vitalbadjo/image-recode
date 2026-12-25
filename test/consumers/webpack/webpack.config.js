const path = require('node:path');

module.exports = {
  entry: './src/main.js',
  output: { path: path.resolve(__dirname, 'dist'), filename: 'main.js', clean: true, publicPath: 'auto' },
};
